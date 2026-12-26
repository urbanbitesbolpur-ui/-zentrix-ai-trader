import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateFibonacciLevels, mergePriceZones, detectClassicalPatterns,
  classifyVolumeAuction, classifyUtcSession, inferWyckoffContext,
  detectHarmonicCandidates, buildKnowledgeContext,
} from "../knowledge-modules.js";
import { analyzeTimeframe } from "../analysis-engine.js";

function swingSequence() {
  const points = [
    { index: 2, time: 120, price: 100, kind: "low" },
    { index: 6, time: 360, price: 120, kind: "high" },
    { index: 10, time: 600, price: 110, kind: "low" },
    { index: 14, time: 840, price: 118, kind: "high" },
    { index: 18, time: 1080, price: 112, kind: "low" },
  ];
  return { sequence: points, highs: points.filter(p => p.kind === "high"), lows: points.filter(p => p.kind === "low") };
}
const bars = Array.from({ length: 40 }, (_, i) => ({
  time: 1_700_000_000 + i * 60, open: 100 + Math.sin(i / 3),
  high: 102 + Math.sin(i / 3), low: 98 + Math.sin(i / 3),
  close: 100 + Math.sin(i / 3), volume: 100 + i,
}));

test("Fibonacci levels use alternating confirmed pivots and expose limitations", () => {
  const result = calculateFibonacciLevels(swingSequence(), 115);
  assert.equal(result.available, true);
  assert.equal(result.impulseDirection, "down");
  assert.equal(result.levels.length, 7);
  assert.equal(result.extensions.length, 2);
  assert.match(result.limitation, /not predictive/);
});
test("Fibonacci is unavailable rather than fabricated without swing evidence", () => {
  assert.equal(calculateFibonacciLevels({ sequence: [] }).available, false);
});
test("overlapping SR, FVG and order-block zones are merged with provenance", () => {
  const zones = mergePriceZones({
    supportResistance: [{ price: 100, zoneLow: 99, zoneHigh: 101, role: "support" }],
    fvgs: [{ low: 100.5, high: 102, direction: "buy" }],
    orderBlocks: [{ low: 101.5, high: 103, direction: "buy" }],
  });
  assert.equal(zones.length, 1);
  assert.equal(zones[0].confluenceCount, 3);
  assert.deepEqual(zones[0].sources.sort(), ["fair_value_gap", "order_block", "support_resistance"]);
});
test("classical double-top detection requires two confirmed highs", () => {
  const pivots = { highs: [{ index: 4, time: 240, price: 110 }, { index: 10, time: 600, price: 110.1 }], lows: [] };
  const found = detectClassicalPatterns(bars, pivots, 1);
  assert.equal(found[0].type, "possible_double_top");
  assert.equal(found[0].status, "heuristic_unconfirmed");
});
test("volume auction context clearly reports OHLC-only limitations", () => {
  const unavailable = classifyVolumeAuction(bars.map(({ volume, ...b }) => b), { available: false, reason: "no reported volume" });
  assert.equal(unavailable.available, false);
  const available = classifyVolumeAuction(bars, { available: true, relativeVolume: 2 });
  assert.equal(available.available, true);
  assert.match(available.limitation, /aggressor side/);
});
test("UTC session labels are deterministic and timezone explicit", () => {
  const result = classifyUtcSession(Date.UTC(2026, 0, 1, 14, 0) / 1000);
  assert.equal(result.session, "overlap");
  assert.match(result.note, /UTC/);
});
test("Wyckoff labels remain hypotheses and require minimum history", () => {
  assert.equal(inferWyckoffContext({ bars: bars.slice(0, 10) }).available, false);
  const result = inferWyckoffContext({ bars });
  assert.equal(result.available, true);
  assert.match(result.limitation, /hypotheses/);
});
test("harmonic screen refuses non-alternating or insufficient pivots", () => {
  assert.equal(detectHarmonicCandidates({ sequence: [] }).available, false);
  const result = detectHarmonicCandidates(swingSequence());
  assert.equal(result.available, true);
  assert.ok(Array.isArray(result.candidates));
});
test("knowledge context exposes modules and explicit unavailable data", () => {
  const result = buildKnowledgeContext({ bars, timeframe: "15m", pivots: swingSequence(), indicators: { volume_based_metrics: { available: false }, volatility: { atr14: 1 } } });
  assert.equal(result.validationStatus, "heuristic_unvalidated");
  assert.equal(result.timeframe, "15m");
  assert.ok(result.fibonacci);
  assert.ok(result.mergedZones);
  assert.ok(result.classicalPatterns);
  assert.ok(result.volumeAuction);
  assert.ok(result.tradingSession);
  assert.ok(result.wyckoff);
  assert.ok(result.harmonicPatterns);
  assert.ok(result.unavailableData.includes("order_book_depth"));
});

test("analyzeTimeframe attaches market knowledge to its returned frame", () => {
  const result = analyzeTimeframe(bars, "1m", { skipFreshness: true });
  assert.equal(result.status, "ok");
  assert.equal(result.knowledge.version, "0.1.0");
  assert.equal(result.knowledge.validationStatus, "heuristic_unvalidated");
  assert.ok(result.knowledge.fibonacci);
  assert.ok(result.knowledge.mergedZones);
  assert.ok(result.knowledge.volumeAuction);
});
