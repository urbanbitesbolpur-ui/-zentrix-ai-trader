import test from "node:test";
import assert from "node:assert/strict";

import {
  PROVIDER_ADAPTER_STATUS,
  BINANCE_TIMEFRAME_MAP,
  OKX_TIMEFRAME_MAP,
  resolveProviderRoute,
  normalizeBinanceKlines,
  buildBinanceKlineStreamUrl,
} from "../provider-router.js";
import { analyzeMultiTimeframe } from "../analysis-engine.js";
import {
  buildMarketDataSnapshot,
  assertDataConsistency,
  buildCompactAIContext,
  buildSnapshotAnalysisPayload,
} from "../market-data-contract.js";
import { classifyUserIntent, executeChartAction } from "../chart-actions.js";

function makeRawBinanceKlines(count = 65, basePrice = 95000, stepMs = 900_000, startMs = 1_766_700_000_000) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const openMs = startMs + i * stepMs;
    const closeMs = openMs + stepMs - 1;
    const drift = Math.sin(i / 4) * 180 + i * 5;
    const o = Math.round((basePrice + drift) * 100) / 100;
    const c = Math.round((o + (i % 2 === 0 ? 45 : -30)) * 100) / 100;
    const h = Math.round((Math.max(o, c) + 25) * 100) / 100;
    const l = Math.round((Math.min(o, c) - 25) * 100) / 100;
    rows.push([openMs, String(o), String(h), String(l), String(c), "14.25", closeMs]);
  }
  return rows;
}

test("single Binance MarketDataSnapshot propagates identically across chart, MTF, AI context, drawings, and candle read", () => {
  const route = resolveProviderRoute("BTCUSD");
  const stepMs = 900_000;
  const raw = makeRawBinanceKlines(65, 95000, stepMs, 1_766_700_000_000);
  // Treat last kline as still forming
  const nowMs = raw.at(-1)[0] + 60_000;
  const normalized = normalizeBinanceKlines(raw, "15m", nowMs);

  assert.equal(normalized.closedCandles.length, 64);
  assert.ok(normalized.formingCandle);
  assert.equal(normalized.formingCandle.closed, false);

  const snapshot = buildMarketDataSnapshot({
    symbol: "BTCUSD",
    timeframe: "15m",
    provider: "Binance",
    providerSymbol: route.providerSymbols.binance,
    quoteBasis: route.quoteBasis,
    closedCandles: normalized.closedCandles,
    formingCandle: normalized.formingCandle,
    liveTick: null, // REST load must NOT fake live_tick
    nowMs,
  });

  // REST forming candle must not falsely claim live_tick
  assert.equal(snapshot.latestPriceKind, "forming_candle_close");
  assert.equal(snapshot.providerSymbol, "BTCUSDT");
  assert.equal(snapshot.quoteBasis, "USDT spot proxy");
  assert.equal(snapshot.closedCandles.length, 64);
  assert.equal(snapshot.chartCandles.length, 65);

  // MTF analysis uses closed candles ONLY (exact match with chart's closed history)
  const tfBars = { "15m": snapshot.closedCandles };
  const mtf = analyzeMultiTimeframe("BTCUSD", tfBars, { activeTimeframe: "15m", skipFreshness: false });
  const payload = buildSnapshotAnalysisPayload(snapshot, mtf, tfBars);

  assert.equal(payload.provider, "Binance");
  assert.equal(payload.provider_symbol, "BTCUSDT");
  assert.equal(payload.quote_basis, "USDT spot proxy");
  assert.equal(payload.snapshot_id, snapshot.snapshotId);
  assert.equal(payload.analysis.timeframes["15m"].lastClose, snapshot.lastClosedCandle.close);
  assert.equal(payload.analysis.ohlc_candles["15m"].at(-1)[4], snapshot.lastClosedCandle.close);
  assert.equal(payload.analysis.source_validation.trusted_for_trade_analysis, false);

  // Consistency gate PASSES for single-snapshot payload
  const check = assertDataConsistency(snapshot, payload);
  assert.equal(check.consistent, true, check.reasons.join("; "));

  // AI compact context receives exact same snapshot, price, quote basis, and consistency PASS
  const aiCtx = buildCompactAIContext(snapshot, {
    layoutMode: "single_chart",
    activeAnalysis: mtf,
    serverAnalysis: payload,
  });
  assert.equal(aiCtx.snapshot_id, snapshot.snapshotId);
  assert.equal(aiCtx.chart.price_source, "Binance");
  assert.equal(aiCtx.chart.provider_symbol, "BTCUSDT");
  assert.equal(aiCtx.chart.quote_basis, "USDT spot proxy");
  assert.equal(aiCtx.chart.last_displayed_price, snapshot.latestPrice);
  assert.equal(aiCtx.recent_closed_candles_ohlc.at(-1)[4], snapshot.lastClosedCandle.close);
  assert.equal(aiCtx.consistency_check.consistent, true);

  // Drawing action inherits exact snapshot provenance and quote-basis disclosure
  const saved = [];
  const drawRes = executeChartAction(
    classifyUserIntent("draw a 1:3 long setup"),
    {
      getSnapshot: () => snapshot,
      getActiveAnalysis: () => mtf,
      addAIDrawing: (d) => { saved.push(d); return { verifiedInState: true, renderedOnCanvas: true }; },
    }
  );
  assert.equal(drawRes.ok, true);
  assert.equal(saved[0].provider, "Binance");
  assert.equal(saved[0].providerSymbol, "BTCUSDT");
  assert.equal(saved[0].quoteBasis, "USDT spot proxy");
  assert.equal(saved[0].snapshotId, snapshot.snapshotId);
  assert.match(drawRes.message, /BTCUSDT/);
  assert.match(drawRes.message, /USDT spot proxy/);

  // read_candle_data returns exact same last closed close + quote-basis disclosure + audit fields
  const auditPrompt = "Audit the current BTCUSD chart. Report provider, exchange symbol, timeframe, latest closed candle timestamp and OHLC, forming candle status, and the last 5 closed candles. State clearly if anything is unavailable.";
  const auditIntent = classifyUserIntent(auditPrompt);
  assert.equal(auditIntent.intent, "read_candle_data");
  assert.equal(auditIntent.params.count, 5);

  const readRes = executeChartAction(
    auditIntent,
    { getSnapshot: () => snapshot }
  );
  assert.equal(readRes.ok, true);
  assert.match(readRes.message, /Provider: Binance/);
  assert.match(readRes.message, /Exchange Symbol: BTCUSDT \(USDT spot proxy\)/);
  assert.match(readRes.message, /Timeframe: 15M/);
  assert.match(readRes.message, /Latest closed candle:/);
  assert.match(readRes.message, /Forming candle status: PRESENT \(unclosed\)/);
  assert.match(readRes.message, /LAST 5 CLOSED CANDLE\(S\)/);

  // Test 3 prompt routes directly to verified draw_trade_setup with 1:3 ratio
  const drawPromptIntent = classifyUserIntent("Draw a valid 1:3 risk-reward trade setup using the current chart snapshot.");
  assert.equal(drawPromptIntent.intent, "draw_trade_setup");
  assert.equal(drawPromptIntent.params.ratio, 3);
});

test("assertDataConsistency rejects Binance-vs-TwelveData, BTCUSDT-vs-BTC/USD, quote basis, and price divergence", () => {
  const closed = normalizeBinanceKlines(makeRawBinanceKlines(25, 95000, 900_000), "15m", 1_766_800_000_000).closedCandles;
  const binanceSnap = buildMarketDataSnapshot({
    symbol: "BTCUSD",
    timeframe: "15m",
    provider: "Binance",
    providerSymbol: "BTCUSDT",
    quoteBasis: "USDT spot proxy",
    closedCandles: closed,
  });

  // Simulated legacy split-brain: Binance chart vs Twelve Data Supabase BTC/USD analysis
  const legacyTwelveDataPayload = {
    symbol: "BTCUSD",
    analysis: {
      source_validation: {
        provider: "Twelve Data",
        provider_symbol: "BTC/USD",
        quote_basis: "spot FX/metal reference",
      },
      timeframes: {
        "15m": { lastClose: binanceSnap.lastClosedCandle.close * 1.03 },
      },
    },
  };

  const res = assertDataConsistency(binanceSnap, legacyTwelveDataPayload);
  assert.equal(res.consistent, false);
  assert.ok(res.reasons.some((r) => /Provider mismatch/i.test(r)));
  assert.ok(res.reasons.some((r) => /Quote\/instrument mismatch/i.test(r)));
  assert.ok(res.reasons.some((r) => /Quote basis mismatch/i.test(r)));
  assert.ok(res.reasons.some((r) => /Price divergence/i.test(r)));
});

test("all 7 timeframes map cleanly to Binance intervals and WS URLs", () => {
  const expected = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"];
  for (const tf of expected) {
    assert.equal(BINANCE_TIMEFRAME_MAP[tf], tf);
    assert.ok(OKX_TIMEFRAME_MAP[tf], `missing OKX interval for ${tf}`);
    assert.equal(
      buildBinanceKlineStreamUrl("BTCUSD", tf),
      `wss://data-stream.binance.vision/ws/btcusdt@kline_${tf}`
    );
    assert.equal(
      buildBinanceKlineStreamUrl("ETHUSD", tf),
      `wss://data-stream.binance.vision/ws/ethusdt@kline_${tf}`
    );
  }
});

test("PROVIDER_ADAPTER_STATUS truthfully reports Binance live and OKX unused; FX/gold never route to Binance", () => {
  assert.equal(PROVIDER_ADAPTER_STATUS.binance_vision.live, true);
  assert.equal(PROVIDER_ADAPTER_STATUS.okx_public.live, false);
  assert.equal(PROVIDER_ADAPTER_STATUS.okx_public.role, "unused_normalizer_adapter");

  assert.equal(resolveProviderRoute("XAUUSD").providerSymbols.binance, undefined);
  assert.equal(resolveProviderRoute("EURUSD").providerSymbols.binance, undefined);
  assert.equal(resolveProviderRoute("XAUUSD").browserDirectRest, false);
  assert.equal(resolveProviderRoute("EURUSD").browserDirectRest, false);
});
