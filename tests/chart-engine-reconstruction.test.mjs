import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveSymbolToken,
  resolveTimeframeToken,
  validateClosedCandles,
  buildMarketDataSnapshot,
  assertDataConsistency,
  buildCompactAIContext,
} from "../market-data-contract.js";

import {
  calculateRRSetupLevels,
  deriveSetupLevelsFromChart,
  classifyUserIntent,
  executeChartAction,
} from "../chart-actions.js";

import { renderOverlays } from "../drawing-engine.js";

function sampleClosedBars(count = 30, base = 2640, step = 900, startSec = 1_766_750_000) {
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin(i / 3) * 4;
    const o = base + wave;
    const c = o + (i % 2 === 0 ? 1.5 : -1.0);
    return {
      time: startSec + i * step,
      open: o,
      high: Math.max(o, c) + 1.2,
      low: Math.min(o, c) - 1.2,
      close: c,
    };
  });
}

test("symbol & timeframe token resolvers handle aliases cleanly", () => {
  assert.equal(resolveSymbolToken("gold"), "XAUUSD");
  assert.equal(resolveSymbolToken("XAU/USD"), "XAUUSD");
  assert.equal(resolveSymbolToken("btc"), "BTCUSD");
  assert.equal(resolveSymbolToken("UNKNOWN99"), null);
  assert.equal(resolveTimeframeToken("15 min"), "15m");
  assert.equal(resolveTimeframeToken("H4"), "4h");
  assert.equal(resolveTimeframeToken("daily"), "1d");
  assert.equal(resolveTimeframeToken("99m"), null);
});

test("validateClosedCandles rejects unclosed, delayed, invalid-quality, and bad OHLC rows", () => {
  const rows = [
    { observed_at: "2026-12-26T10:01:00Z", open_price: 100, high_price: 102, low_price: 99, close_price: 101, quality_status: "valid", is_delayed: false, raw_metadata: { candle_open: "2026-12-26T10:00:00Z", closed_candle: true } },
    { observed_at: "2026-12-26T10:02:00Z", open_price: 101, high_price: 103, low_price: 100, close_price: 102, quality_status: "valid", is_delayed: false, raw_metadata: { candle_open: "2026-12-26T10:01:00Z", closed_candle: false } }, // forming
    { observed_at: "2026-12-26T10:03:00Z", open_price: 101, high_price: 103, low_price: 100, close_price: 102, quality_status: "valid", is_delayed: true, raw_metadata: { candle_open: "2026-12-26T10:02:00Z", closed_candle: true } }, // delayed
    { observed_at: "2026-12-26T10:04:00Z", open_price: 101, high_price: 99, low_price: 100, close_price: 101, quality_status: "valid", is_delayed: false, raw_metadata: { candle_open: "2026-12-26T10:03:00Z", closed_candle: true } }, // bad high
    { observed_at: "2026-12-26T10:01:00Z", open_price: 100, high_price: 104, low_price: 99, close_price: 103, quality_status: "valid", is_delayed: false, raw_metadata: { candle_open: "2026-12-26T10:00:00Z", closed_candle: true } }, // dup
  ];
  const res = validateClosedCandles(rows, "1m");
  assert.equal(res.bars.length, 1);
  assert.equal(res.rejected.length, 3);
  assert.equal(res.duplicatesRemoved, 1);
  assert.equal(res.bars[0].close, 103);
});

test("buildMarketDataSnapshot separates closed vs forming candle and classifies freshness", () => {
  const closed = sampleClosedBars(10, 2600, 60, 1_766_770_000);
  const lastTime = closed.at(-1).time;
  const nowMs = (lastTime + 60 + 20) * 1000;

  const freshSnap = buildMarketDataSnapshot({
    symbol: "XAUUSD",
    timeframe: "1m",
    provider: "Twelve Data",
    closedCandles: closed,
    formingCandle: { time: lastTime + 60, open: 2601, high: 2603, low: 2600, close: 2602.5, partial: true },
    liveTick: { symbol: "XAUUSD", price: 2602.8, receivedAtMs: nowMs - 2000 },
    nowMs,
  });
  assert.equal(freshSnap.sourceStatus, "live");
  assert.equal(freshSnap.latestPrice, 2602.8);
  assert.equal(freshSnap.latestPriceKind, "live_tick");
  assert.equal(freshSnap.closedCandles.length, 10);
  assert.equal(freshSnap.chartCandles.length, 11);
  assert.equal(freshSnap.formingCandle.closed, false);

  const staleSnap = buildMarketDataSnapshot({
    symbol: "XAUUSD",
    timeframe: "1m",
    provider: "Twelve Data",
    closedCandles: closed,
    nowMs: (lastTime + 3600) * 1000,
  });
  assert.equal(staleSnap.sourceStatus, "stale");
  assert.equal(staleSnap.isStale, true);
  assert.equal(staleSnap.isFresh, false);
});

test("assertDataConsistency catches symbol, provider, and price mismatches", () => {
  const snap = buildMarketDataSnapshot({
    symbol: "XAUUSD",
    timeframe: "15m",
    provider: "Twelve Data",
    closedCandles: sampleClosedBars(10, 2650, 900),
  });
  const ok = assertDataConsistency(snap, {
    symbol: "XAUUSD",
    analysis: { source_validation: { provider: "Twelve Data" }, timeframes: { "15m": { lastClose: snap.lastClosedCandle.close } } },
  });
  assert.equal(ok.consistent, true);

  const bad = assertDataConsistency(snap, {
    symbol: "BTCUSD",
    analysis: { source_validation: { provider: "OANDA v20" }, timeframes: { "15m": { lastClose: 95000 } } },
  });
  assert.equal(bad.consistent, false);
  assert.equal(bad.reasons.length, 3);
});

test("calculateRRSetupLevels enforces exact 1:3 Long and Short formulas and rejects invalid levels", () => {
  const longSetup = calculateRRSetupLevels({ direction: "long", entry: 2650, stopLoss: 2640, ratio: 3 });
  assert.equal(longSetup.ok, true);
  assert.equal(longSetup.risk, 10);
  assert.equal(longSetup.reward, 30);
  assert.equal(longSetup.takeProfit, 2680);

  const shortSetup = calculateRRSetupLevels({ direction: "short", entry: 2650, stopLoss: 2660, ratio: 3 });
  assert.equal(shortSetup.ok, true);
  assert.equal(shortSetup.risk, 10);
  assert.equal(shortSetup.reward, 30);
  assert.equal(shortSetup.takeProfit, 2620);

  assert.equal(calculateRRSetupLevels({ direction: "long", entry: 2640, stopLoss: 2650, ratio: 3 }).ok, false);
  assert.equal(calculateRRSetupLevels({ direction: "short", entry: 2650, stopLoss: 2640, ratio: 3 }).ok, false);
  assert.equal(calculateRRSetupLevels({ direction: "long", entry: 2650, stopLoss: 2650, ratio: 3 }).ok, false);
});

test("classifyUserIntent routes chart actions instead of dumping technical analysis", () => {
  assert.equal(classifyUserIntent("draw a 1:3 long setup").intent, "draw_trade_setup");
  const exact = classifyUserIntent("draw short setup entry 2650 sl 2660 1:3");
  assert.equal(exact.intent, "draw_trade_setup");
  assert.equal(exact.params.direction, "short");
  assert.equal(exact.params.entry, 2650);
  assert.equal(exact.params.stopLoss, 2660);
  assert.equal(exact.params.ratio, 3);

  assert.equal(classifyUserIntent("draw horizontal line at 2645").intent, "add_annotation");
  assert.equal(classifyUserIntent("mark support zone 2620-2630").intent, "add_annotation");
  assert.equal(classifyUserIntent("switch to 15m").intent, "change_timeframe");
  assert.equal(classifyUserIntent("switch to BTCUSD").intent, "switch_symbol");
  assert.equal(classifyUserIntent("clear AI drawings").intent, "remove_drawing");
  assert.equal(classifyUserIntent("read last 5 candles").intent, "read_candle_data");
  assert.equal(classifyUserIntent("Perform a full analysis of XAUUSD").intent, "analyze_chart");
});

test("executeChartAction validates drawing receipt and never fakes success", () => {
  const closed = sampleClosedBars(25, 2650, 900);
  const snap = buildMarketDataSnapshot({
    symbol: "XAUUSD",
    timeframe: "15m",
    provider: "Twelve Data",
    closedCandles: closed,
    nowMs: (closed.at(-1).time + 910) * 1000,
  });

  // Successful verified draw
  const saved = [];
  const resOk = executeChartAction(
    classifyUserIntent("draw long setup entry 2650 sl 2640 1:3"),
    {
      getSnapshot: () => snap,
      addAIDrawing: (d) => { saved.push(d); return { verifiedInState: true, renderedOnCanvas: true }; },
    }
  );
  assert.equal(resOk.ok, true);
  assert.equal(resOk.drawing.takeProfit, 2680);
  assert.equal(saved.length, 1);
  assert.match(resOk.message, /state=CONFIRMED/);

  // Simulated engine failure -> MUST NOT claim success
  const resFail = executeChartAction(
    classifyUserIntent("draw long setup entry 2650 sl 2640 1:3"),
    {
      getSnapshot: () => snap,
      addAIDrawing: () => ({ verifiedInState: false, renderedOnCanvas: false }),
    }
  );
  assert.equal(resFail.ok, false);
  assert.equal(resFail.status, "failed");

  // Missing candle rejection
  const resNoData = executeChartAction(
    classifyUserIntent("draw a 1:3 long setup"),
    { getSnapshot: () => null, addAIDrawing: () => ({ verifiedInState: true, renderedOnCanvas: true }) }
  );
  assert.equal(resNoData.ok, false);
  assert.equal(resNoData.status, "rejected");

  // Structural derived setup without explicit numbers
  const derived = deriveSetupLevelsFromChart({ direction: "long", ratio: 3, snapshot: snap });
  assert.equal(derived.ok, true);
  assert.equal(derived.actualRR, 3);
  assert.ok(derived.takeProfit > derived.entry);
  assert.ok(derived.stopLoss < derived.entry);
});

test("buildCompactAIContext emits structured compact payload without bloated dumps", () => {
  const closed = sampleClosedBars(40, 2650, 900);
  const snap = buildMarketDataSnapshot({
    symbol: "XAUUSD",
    timeframe: "15m",
    provider: "Twelve Data",
    closedCandles: closed,
  });
  const ctx = buildCompactAIContext(snap, { layoutMode: "single_chart", userDrawings: [], aiActionDrawings: [] });
  assert.equal(ctx.available, true);
  assert.equal(ctx.symbol, "XAUUSD");
  assert.equal(ctx.recent_closed_candles_ohlc.length, 20);
  assert.ok(ctx.action_capabilities.includes("draw_trade_setup"));
  assert.ok(JSON.stringify(ctx).length < 4000, "compact context should stay lightweight");
});

test("renderOverlays renders 1:3 rr_box and rr_long, rejects inverted geometry, and tracks renderedIds", () => {
  const calls = [];
  const ctx = {
    setTransform: () => {},
    clearRect: () => {},
    save: () => {},
    restore: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fill: () => {},
    fillRect: (...args) => calls.push(["fillRect", ...args]),
    strokeRect: (...args) => calls.push(["strokeRect", ...args]),
    rect: () => {},
    arc: () => {},
    setLineDash: () => {},
    measureText: (s) => ({ width: s.length * 6 }),
    fillText: (s) => calls.push(["fillText", s]),
  };
  const barTimes = [1000, 1900, 2800];
  const chart = {
    timeScale: () => ({
      width: () => 600,
      timeToCoordinate: (t) => 100 + (t - 1000) / 10,
      getVisibleRange: () => ({ from: 1000, to: 4000 }),
    }),
  };
  const series = {
    priceToCoordinate: (p) => 400 - (p - 2630) * 5,
  };
  const out = renderOverlays({
    ctx,
    width: 660,
    height: 400,
    dpr: 1,
    chart,
    series,
    barTimes,
    stepSeconds: 900,
    aiDrawings: [
      { id: "valid-rr", layer: "setup", type: "rr_box", direction: "buy", startTime: 1900, endTime: 2800, entry: 2650, stopLoss: 2640, takeProfit: 2680, rr: 3 },
      { id: "bad-rr", layer: "setup", type: "rr_box", direction: "buy", startTime: 1900, endTime: 2800, entry: 2640, stopLoss: 2650, takeProfit: 2680, rr: 3 },
    ],
    userDrawings: [
      { id: "u-rr-long", type: "rr_long", points: [{ time: 1000, price: 2650 }, { time: 1900, price: 2640 }] },
    ],
    overlaysEnabled: true,
  });
  assert.equal(out.renderedIds.has("valid-rr"), true);
  assert.equal(out.renderedIds.has("bad-rr"), false);
  assert.equal(out.renderedIds.has("u-rr-long"), true);
  assert.ok(calls.some((c) => c[0] === "fillText" && String(c[1]).includes("LONG 1:3")), "manual rr_long must default to 1:3");
});
