import test from "node:test";
import assert from "node:assert/strict";
import { STRATEGY_CONFIG } from "../strategy-config.js";
import { normalizeBars, computeIndicators, computePriceBands, detectSwingPivots, detectStructureEvents, analyzeTimeframe } from "../analysis-engine.js";
import { buildMarketDataSnapshot, buildCompactAIContext } from "../market-data-contract.js";

function risingBars(count = 60) {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + i;
    return { time: 1_700_000_000 + i * 60, open: close - 0.4, high: close + 0.2, low: close - 0.7, close, volume: 100 + i };
  });
}
function rangeBars(count = 60) {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + Math.sin(i / 2.8) * 2;
    const previous = i ? 100 + Math.sin((i - 1) / 2.8) * 2 : close;
    return { time: 1_700_000_000 + i * 60, open: previous, high: Math.max(previous, close) + 0.35, low: Math.min(previous, close) - 0.35, close };
  });
}

test("configuration marks thresholds unvalidated and probability unavailable", () => {
  assert.equal(STRATEGY_CONFIG.validationStatus, "initial_hypothesis_unvalidated");
  assert.equal(STRATEGY_CONFIG.probabilityCalibration.probability, null);
  assert.equal(STRATEGY_CONFIG.probabilityCalibration.status, "unavailable");
});
test("normalization preserves exchange volume and does not invent missing volume", () => {
  const bars = normalizeBars([
    [1000, 10, 12, 9, 11, 123.4],
    { time: 2000, open: 11, high: 13, low: 10, close: 12, volume: 456.7 },
    { time: 3000, open: 12, high: 14, low: 11, close: 13 },
  ]);
  assert.equal(bars[0].volume, 123.4);
  assert.equal(bars[1].volume, 456.7);
  assert.equal(Object.hasOwn(bars[2], "volume"), false);
});
test("volume metrics require a complete reported-volume window", () => {
  const available = computeIndicators(risingBars(30)).volume_based_metrics;
  assert.equal(available.available, true);
  assert.equal(available.source, "exchange_reported_candle_volume");
  assert.ok(available.relativeVolume > 0);
  const unavailable = computeIndicators(rangeBars(30)).volume_based_metrics;
  assert.equal(unavailable.available, false);
  assert.match(unavailable.reason, /reported volume/);
});
test("Bollinger and Donchian bands use trailing 20-bar windows", () => {
  const bands = computePriceBands(risingBars(30));
  assert.ok(bands.bollinger20.upper > bands.bollinger20.middle);
  assert.ok(bands.bollinger20.middle > bands.bollinger20.lower);
  assert.equal(bands.donchian20.high, 129.2);
  assert.equal(bands.donchian20.low, 109.3);
});
test("structure events cannot use pivots before right-side confirmation", () => {
  const raw = [
    [100, 101, 99, 100], [100, 102, 99, 101], [101, 112, 100, 108],
    [108, 110, 103, 105], [105, 107, 100, 102], [102, 114, 101, 113],
    [113, 115, 110, 114], [114, 116, 111, 115], [115, 117, 112, 116],
  ];
  const bars = raw.map((r, i) => ({ time: 1000 + i * 60, open: r[0], high: r[1], low: r[2], close: r[3] }));
  const pivots = detectSwingPivots(bars, 2, 2);
  const result = detectStructureEvents(bars, pivots, 2);
  for (const event of result.events) {
    const pivot = [...pivots.highs, ...pivots.lows].find((p) => p.time === event.swingTime);
    assert.ok(pivot);
    assert.ok(event.index >= pivot.index + 2);
  }
});
test("future-bar invariance: later bars cannot rewrite earlier structure events", () => {
  const bars = risingBars(70).map((b, i) => ({ ...b, high: b.close + (i % 7 === 0 ? 1.8 : 0.25), low: b.close - (i % 9 === 0 ? 1.4 : 0.25) }));
  const prefix = bars.slice(0, 55);
  const full = detectStructureEvents(bars, detectSwingPivots(bars, 2, 2), 1).events.filter((e) => e.index <= 54);
  const partial = detectStructureEvents(prefix, detectSwingPivots(prefix, 2, 2), 1).events.filter((e) => e.index <= 54);
  assert.deepEqual(full, partial);
});
test("clean impulsive trend without pullbacks receives a directional read", () => {
  const result = analyzeTimeframe(risingBars(60), "1m", { skipFreshness: true });
  assert.equal(result.direction, "buy");
  assert.equal(result.priorTrend, "bullish");
  assert.equal(result.trendFallback.reason, "directional_efficiency_and_atr_confirmed");
});
test("reported volume survives snapshot creation and reaches compact AI context", () => {
  const bars = risingBars(40);
  const snapshot = buildMarketDataSnapshot({
    symbol: "BTCUSD",
    timeframe: "1m",
    provider: "Binance",
    providerSymbol: "BTCUSDT",
    quoteBasis: "USDT spot proxy",
    closedCandles: bars,
    nowMs: (bars.at(-1).time + 60) * 1000,
  });
  const analysis = analyzeTimeframe(snapshot.closedCandles, "1m", { skipFreshness: true });
  const context = buildCompactAIContext(snapshot, { activeAnalysis: { timeframes: { "1m": analysis } } });
  assert.equal(context.volume_context.available, true);
  assert.equal(context.recent_closed_candles_volume.length, 20);
  assert.equal(context.structure_summary.volume_based_metrics.available, true);
  assert.ok(context.structure_summary.bands.bollinger20);
});

test("a range with an isolated wick sweep does not get directional bias from the sweep alone", () => {
  const bars = rangeBars(60);
  bars[58].high += 2.5;
  const result = analyzeTimeframe(bars, "1m", { skipFreshness: true });
  assert.equal(result.direction, "none", JSON.stringify({ direction: result.direction, priorTrend: result.priorTrend, marketCondition: result.marketCondition, bullishBos: result.bullishBos, bearishBos: result.bearishBos, bullishMss: result.bullishMss, bearishMss: result.bearishMss, sweepLow: result.sweepLow, sweepHigh: result.sweepHigh }));
  assert.equal(result.trendFallback.direction, "none");
});
