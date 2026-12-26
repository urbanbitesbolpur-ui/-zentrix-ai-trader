/**
 * ZENTRIX Market Knowledge Modules
 * Deterministic, OHLC-derived context. All pattern labels are hypotheses,
 * never calibrated probabilities or standalone trade triggers.
 */
const finite = (v) => Number.isFinite(Number(v));
const round = (v, n = 6) => finite(v) ? Math.round(Number(v) * 10 ** n) / 10 ** n : null;
const median = (values) => {
  const a = values.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

export function calculateFibonacciLevels(pivots, currentPrice = null) {
  const seq = (pivots?.sequence || []).filter(p => finite(p.price) && finite(p.index)).slice(-12);
  if (seq.length < 2) return { available: false, reason: "At least two confirmed swing points are required.", levels: [] };
  let a = null, b = null;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i].kind !== seq[i - 1].kind && Math.abs(seq[i].index - seq[i - 1].index) >= 2) {
      a = seq[i - 1]; b = seq[i]; break;
    }
  }
  if (!a || !b || a.price === b.price) return { available: false, reason: "No usable alternating confirmed swing leg was found.", levels: [] };
  const low = Math.min(a.price, b.price), high = Math.max(a.price, b.price);
  const range = high - low;
  const impulseDirection = b.price > a.price ? "up" : "down";
  const ratios = [
    ["0", 0], ["0.236", 0.236], ["0.382", 0.382], ["0.5", 0.5],
    ["0.618", 0.618], ["0.786", 0.786], ["1", 1],
  ];
  const levels = ratios.map(([ratio, value]) => ({
    ratio, value,
    price: round(impulseDirection === "up" ? high - range * value : low + range * value),
    kind: value === 0 || value === 1 ? "swing_endpoint" : "retracement",
  }));
  const extensions = [1.272, 1.618].map(value => ({
    ratio: String(value), value,
    price: round(impulseDirection === "up" ? low + range * value : high - range * value),
    kind: "extension",
  }));
  return {
    available: true, method: "latest_alternating_confirmed_swings",
    impulseDirection, swingStart: { index: a.index, time: a.time, price: a.price },
    swingEnd: { index: b.index, time: b.time, price: b.price },
    currentPrice: finite(currentPrice) ? Number(currentPrice) : null,
    levels, extensions,
    limitation: "Swing selection is deterministic but heuristic; Fibonacci levels are reference prices, not predictive support or targets.",
  };
}

export function mergePriceZones({ supportResistance = [], fvgs = [], orderBlocks = [], atr = null } = {}) {
  const candidates = [
    ...supportResistance.map(z => ({ source: "support_resistance", low: z.zoneLow ?? z.price, high: z.zoneHigh ?? z.price, role: z.role, strength: z.strength, time: z.startTime })),
    ...fvgs.map(z => ({ source: "fair_value_gap", low: z.low, high: z.high, role: z.direction === "buy" ? "demand" : "supply", status: z.status, time: z.startTime })),
    ...orderBlocks.map(z => ({ source: "order_block", low: z.low, high: z.high, role: z.direction === "buy" ? "demand" : "supply", status: z.status, time: z.startTime })),
  ].filter(z => finite(z.low) && finite(z.high) && Number(z.high) >= Number(z.low))
   .map(z => ({ ...z, low: Number(z.low), high: Number(z.high) }))
   .sort((a, b) => a.low - b.low);
  const tolerance = finite(atr) && Number(atr) > 0 ? Number(atr) * 0.08 : 0;
  const groups = [];
  for (const zone of candidates) {
    const last = groups.at(-1);
    if (last && zone.low <= last.high + tolerance) {
      last.low = Math.min(last.low, zone.low);
      last.high = Math.max(last.high, zone.high);
      last.sources.push(zone.source);
      if (zone.role && !last.roles.includes(zone.role)) last.roles.push(zone.role);
      if (zone.time != null) last.latestSourceTime = Math.max(last.latestSourceTime ?? 0, zone.time);
    } else {
      groups.push({ low: zone.low, high: zone.high, sources: [zone.source], roles: zone.role ? [zone.role] : [], latestSourceTime: zone.time ?? null });
    }
  }
  return groups.map((g, index) => ({
    id: `merged-zone-${index + 1}`, low: round(g.low), high: round(g.high),
    midpoint: round((g.low + g.high) / 2),
    sources: [...new Set(g.sources)], roles: g.roles,
    confluenceCount: new Set(g.sources).size,
    status: "observed_zone_not_confirmed_support_or_resistance",
    evidence: "Overlapping OHLC-derived zones were consolidated; source overlap does not prove future reaction.",
  }));
}

export function detectClassicalPatterns(bars, pivots, atr = null) {
  const highs = (pivots?.highs || []).slice(-4);
  const lows = (pivots?.lows || []).slice(-4);
  const tolerance = finite(atr) && Number(atr) > 0 ? Number(atr) * 0.35 : (bars.at(-1)?.close ?? 1) * 0.001;
  const found = [];
  const add = (type, direction, points, note) => found.push({
    type, direction, status: "heuristic_unconfirmed",
    points: points.map(p => ({ time: p.time, price: round(p.price) })),
    evidence: note,
    limitation: "Geometric OHLC heuristic; no neckline confirmation, volume validation, or statistical edge implied.",
  });
  if (highs.length >= 2) {
    const [a, b] = highs.slice(-2);
    if (Math.abs(a.price - b.price) <= tolerance && b.index > a.index) add("possible_double_top", "bearish", [a, b], "Two confirmed swing highs are within the configured price tolerance.");
  }
  if (lows.length >= 2) {
    const [a, b] = lows.slice(-2);
    if (Math.abs(a.price - b.price) <= tolerance && b.index > a.index) add("possible_double_bottom", "bullish", [a, b], "Two confirmed swing lows are within the configured price tolerance.");
  }
  if (highs.length >= 3 && lows.length >= 3) {
    const h = highs.slice(-3), l = lows.slice(-3);
    const descendingHighs = h[0].price > h[1].price + tolerance * 0.15 && h[1].price > h[2].price + tolerance * 0.15;
    const risingLows = l[0].price < l[1].price - tolerance * 0.15 && l[1].price < l[2].price - tolerance * 0.15;
    if (descendingHighs && risingLows) add("possible_symmetrical_triangle", "neutral", [h[0], h[2], l[0], l[2]], "Confirmed swing highs descend while confirmed swing lows rise.");
  }
  return found;
}

export function classifyVolumeAuction(bars, volumeMetrics) {
  if (!volumeMetrics?.available || !bars.length || !finite(bars.at(-1)?.volume)) {
    return { available: false, classification: "unavailable", reason: volumeMetrics?.reason || "Reported candle volume is unavailable." };
  }
  const last = bars.at(-1);
  const range = last.high - last.low;
  const closeLocation = range > 0 ? (last.close - last.low) / range : 0.5;
  const relativeVolume = volumeMetrics.relativeVolume;
  let classification = "ordinary_participation";
  if (finite(relativeVolume) && relativeVolume >= 1.5 && closeLocation >= 0.75 && last.close > last.open) classification = "high_participation_bullish_close";
  else if (finite(relativeVolume) && relativeVolume >= 1.5 && closeLocation <= 0.25 && last.close < last.open) classification = "high_participation_bearish_close";
  else if (finite(relativeVolume) && relativeVolume >= 1.5 && closeLocation > 0.35 && closeLocation < 0.65) classification = "high_volume_two_sided_or_absorption_candidate";
  return {
    available: true, classification, relativeVolume: relativeVolume ?? null,
    closeLocation: round(closeLocation, 3),
    source: "exchange_reported_candle_volume",
    limitation: "Close-location and candle volume cannot establish aggressor side, absorption, delta, or order-book imbalance.",
  };
}

export function classifyUtcSession(timestampSeconds) {
  if (!finite(timestampSeconds)) return { available: false, session: "unknown", reason: "Candle timestamp unavailable." };
  const date = new Date(Number(timestampSeconds) * 1000);
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
  const inRange = (start, end) => hour >= start && hour < end;
  const active = [];
  if (inRange(0, 9)) active.push("asia");
  if (inRange(7, 16)) active.push("london");
  if (inRange(13, 22)) active.push("new_york");
  const session = active.length > 1 ? "overlap" : active[0] || "off_hours";
  return {
    available: true, session, activeSessions: active,
    utcHour: round(hour, 2), utcDay: date.getUTCDay(),
    note: "Fixed UTC windows are approximate market-session labels; holidays, daylight-saving changes, and instrument-specific hours are not modelled.",
  };
}

export function inferWyckoffContext({ bars = [], pivots = {}, sweeps = [], volumeMetrics = null } = {}) {
  if (bars.length < 30) return { available: false, phase: "insufficient_history", reason: "At least 30 bars are required for this heuristic." };
  const recent = bars.slice(-30);
  const high = Math.max(...recent.map(b => b.high));
  const low = Math.min(...recent.map(b => b.low));
  const width = high - low;
  const drift = recent.at(-1).close - recent[0].close;
  const normalizedDrift = width > 0 ? drift / width : 0;
  const recentSweep = sweeps.at(-1) ?? null;
  let phase = "unclassified";
  if (Math.abs(normalizedDrift) < 0.2 && recentSweep?.type === "SSL_SWEEP" && recent.at(-1).close > low + width * 0.55) phase = "possible_spring_or_accumulation";
  else if (Math.abs(normalizedDrift) < 0.2 && recentSweep?.type === "BSL_SWEEP" && recent.at(-1).close < high - width * 0.55) phase = "possible_upthrust_or_distribution";
  else if (normalizedDrift > 0.55) phase = "markup_candidate";
  else if (normalizedDrift < -0.55) phase = "markdown_candidate";
  return {
    available: true, phase, normalizedRangeDrift: round(normalizedDrift, 3),
    range: { high: round(high), low: round(low) },
    volumeAvailable: Boolean(volumeMetrics?.available),
    evidence: recentSweep ? [recentSweep.type, "30-bar range context"] : ["30-bar range context"],
    limitation: "Wyckoff phase labels are coarse hypotheses from OHLC and optional candle volume; no composite-operator intent is inferred.",
  };
}

export function detectHarmonicCandidates(pivots, tolerance = 0.08) {
  const seq = (pivots?.sequence || []).slice(-5);
  if (seq.length < 5) return { available: false, candidates: [], reason: "Five alternating confirmed pivots are required." };
  const [x, a, b, c, d] = seq;
  if (seq.some((p, i) => i && p.kind === seq[i - 1].kind)) return { available: true, candidates: [], reason: "Latest five pivots do not alternate high/low." };
  const xa = Math.abs(a.price - x.price), ab = Math.abs(b.price - a.price), bc = Math.abs(c.price - b.price), cd = Math.abs(d.price - c.price), xd = Math.abs(d.price - x.price);
  if (![xa, ab, bc, cd, xd].every(v => v > 0)) return { available: true, candidates: [], reason: "Degenerate swing leg." };
  const ratios = { ab_xa: ab / xa, bc_ab: bc / ab, cd_bc: cd / bc, xd_xa: xd / xa };
  const near = (v, target) => Math.abs(v - target) <= tolerance;
  const matches = [];
  if (near(ratios.ab_xa, 0.618) && ratios.bc_ab >= 0.382 - tolerance && ratios.bc_ab <= 0.886 + tolerance && near(ratios.cd_bc, 1.618) && near(ratios.xd_xa, 0.786)) matches.push("gartley_candidate");
  if (near(ratios.ab_xa, 0.786) && ratios.bc_ab >= 0.382 - tolerance && ratios.bc_ab <= 0.886 + tolerance && ratios.cd_bc >= 2.24 - tolerance && ratios.cd_bc <= 3.618 + tolerance && near(ratios.xd_xa, 1)) matches.push("bat_candidate");
  return {
    available: true,
    candidates: matches.map(type => ({ type, status: "heuristic_unconfirmed", direction: d.price < c.price ? "potential_bullish" : "potential_bearish", ratios: Object.fromEntries(Object.entries(ratios).map(([k, v]) => [k, round(v, 3)])), tolerance })),
    ratios: Object.fromEntries(Object.entries(ratios).map(([k, v]) => [k, round(v, 3)])),
    limitation: "Simplified five-pivot ratio screen only; no PRZ, invalidation, trend context, or empirical validation. Never a standalone trigger.",
  };
}

export function buildKnowledgeContext({ bars = [], timeframe = "unknown", pivots = {}, indicators = {}, supportResistance = [], fvgs = [], orderBlocks = [], sweeps = [] } = {}) {
  const last = bars.at(-1) ?? null;
  const atr = indicators.volatility?.atr14 ?? null;
  const volume = indicators.volume_based_metrics ?? { available: false, reason: "Volume metrics not supplied." };
  return {
    version: "0.1.0",
    validationStatus: "heuristic_unvalidated",
    timeframe,
    fibonacci: calculateFibonacciLevels(pivots, last?.close ?? null),
    mergedZones: mergePriceZones({ supportResistance, fvgs, orderBlocks, atr }),
    classicalPatterns: detectClassicalPatterns(bars, pivots, atr),
    volumeAuction: classifyVolumeAuction(bars, volume),
    tradingSession: classifyUtcSession(last?.time),
    wyckoff: inferWyckoffContext({ bars, pivots, sweeps, volumeMetrics: volume }),
    harmonicPatterns: detectHarmonicCandidates(pivots),
    unavailableData: [
      "bid_ask_delta", "cumulative_volume_delta", "order_book_depth",
      "intermarket_confirmation", "macro_calendar",
    ],
    globalLimitation: "All outputs are deterministic OHLC-derived context or exchange-reported candle-volume heuristics. No probabilities, trade recommendations, or profitability claims are produced.",
  };
}
