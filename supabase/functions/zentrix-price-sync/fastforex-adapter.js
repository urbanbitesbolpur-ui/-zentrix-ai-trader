/**
 * fastFOREX OHLC normalization and aggregation.
 * Provider-native intervals are 1 minute, 1 hour and 1 day. The app's
 * 5m/15m/30m/4h candles are built only from complete, contiguous native bars.
 */
export const FASTFOREX_TIMEFRAME_MS = Object.freeze({
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
});

function timestampMs(value) {
  if (typeof value === "number" || /^\d{10,13}$/.test(String(value ?? ""))) {
    const n = Number(value);
    return n < 1e12 ? n * 1000 : n;
  }
  return Date.parse(String(value ?? ""));
}

export function normalizeFastForexOhlc(payload, timeframe, nowMs = Date.now()) {
  const stepMs = FASTFOREX_TIMEFRAME_MS[timeframe];
  const rows = Array.isArray(payload?.results) ? payload.results : [];
  if (!stepMs) return { candles: [], rejected: rows.length };
  const byOpen = new Map();
  let rejected = 0;
  for (const row of rows) {
    const openTime = timestampMs(row?.dtm ?? row?.tsp);
    const open = Number(row?.o), high = Number(row?.h), low = Number(row?.l), close = Number(row?.c);
    if (!Number.isFinite(openTime) || ![open, high, low, close].every(Number.isFinite) ||
        open <= 0 || high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
      rejected++;
      continue;
    }
    const closeTime = openTime + stepMs;
    if (closeTime > nowMs) continue;
    byOpen.set(openTime, {
      openTime, closeTime, o: open, h: high, l: low, c: close,
      timezone: "UTC · fastFOREX BID OHLC",
    });
  }
  return {
    candles: [...byOpen.values()].sort((a, b) => a.openTime - b.openTime),
    rejected,
  };
}

export function aggregateFastForexCandles(baseCandles, timeframe, nowMs = Date.now()) {
  const targetMs = FASTFOREX_TIMEFRAME_MS[timeframe];
  const baseTimeframe = timeframe === "4h" ? "1h" : "1m";
  const baseMs = FASTFOREX_TIMEFRAME_MS[baseTimeframe];
  if (!targetMs || !baseMs || targetMs <= baseMs || targetMs % baseMs !== 0) return [];
  const expected = targetMs / baseMs;
  const groups = new Map();
  for (const candle of baseCandles ?? []) {
    const bucket = Math.floor(candle.openTime / targetMs) * targetMs;
    if (bucket + targetMs > nowMs) continue;
    const group = groups.get(bucket) ?? [];
    group.push(candle);
    groups.set(bucket, group);
  }
  const output = [];
  for (const [bucket, group] of groups) {
    group.sort((a, b) => a.openTime - b.openTime);
    if (group.length !== expected) continue;
    if (group.some((bar, i) => bar.openTime !== bucket + i * baseMs)) continue;
    output.push({
      openTime: bucket,
      closeTime: bucket + targetMs,
      o: group[0].o,
      h: Math.max(...group.map((bar) => bar.h)),
      l: Math.min(...group.map((bar) => bar.l)),
      c: group[group.length - 1].c,
      timezone: "UTC · aggregated from complete fastFOREX BID candles",
    });
  }
  return output.sort((a, b) => a.openTime - b.openTime);
}

/**
 * Request enough native bars to preserve at least 60 complete bars in every
 * requested Zentrix timeframe, plus useful 1m/1h context where requested.
 */
export function fastForexFetchPlan(timeframes) {
  const requested = new Set(timeframes ?? []);
  const plan = { minute: 0, hour: 0, day: 0 };
  if (requested.has("1m")) plan.minute = Math.max(plan.minute, 250);
  if (requested.has("5m")) plan.minute = Math.max(plan.minute, 300);
  if (requested.has("15m")) plan.minute = Math.max(plan.minute, 900);
  if (requested.has("30m")) plan.minute = Math.max(plan.minute, 1800);
  if (requested.has("1h")) plan.hour = Math.max(plan.hour, 200);
  if (requested.has("4h")) plan.hour = Math.max(plan.hour, 240);
  if (requested.has("1d")) plan.day = Math.max(plan.day, 100);
  return plan;
}
