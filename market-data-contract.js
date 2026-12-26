/**
 * ZENTRIX AI Trading — Unified Market-Data Contract
 *
 * Single authoritative snapshot format shared by:
 *   - Chart rendering (single & four-chart)
 *   - Technical & structure indicator engine (closed candles ONLY)
 *   - AI drawing & action engine
 *   - AI conversation context builder
 *   - Setup lifecycle tracker
 *
 * Guarantees:
 *   - No fabricated candles or silent stale fallbacks
 *   - Explicit separation of closed candles vs live forming candle
 *   - Explicit symbol, timeframe, provider, timestamps, and freshness status
 */

import { TIMEFRAME_SECONDS, TIMEFRAME_MAX_AGE_MS, normalizeBars } from "./analysis-engine.js";

export const SUPPORTED_SYMBOLS = [
  "XAUUSD", "XAGUSD", "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD",
  "AUDUSD", "NZDUSD", "EURJPY", "GBPJPY", "EURGBP", "EURCHF", "EURCAD",
  "EURAUD", "EURNZD", "GBPCHF", "GBPCAD", "GBPAUD", "GBPNZD", "AUDJPY",
  "AUDCAD", "AUDCHF", "AUDNZD", "NZDJPY", "NZDCAD", "NZDCHF", "CADJPY",
  "CADCHF", "CHFJPY", "BTCUSD", "ETHUSD", "QQQ", "SPY", "DIA",
];

export const SYMBOL_ALIASES = {
  GOLD: "XAUUSD",
  "XAU/USD": "XAUUSD",
  SILVER: "XAGUSD",
  "XAG/USD": "XAGUSD",
  BITCOIN: "BTCUSD",
  BTC: "BTCUSD",
  "BTC/USD": "BTCUSD",
  ETHEREUM: "ETHUSD",
  ETH: "ETHUSD",
  "ETH/USD": "ETHUSD",
  NASDAQ: "QQQ",
  NAS100: "QQQ",
  SPX: "SPY",
  SP500: "SPY",
  "S&P500": "SPY",
  DOW: "DIA",
  US30: "DIA",
};

export function resolveSymbolToken(input) {
  const raw = String(input || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!raw) return null;
  if (SYMBOL_ALIASES[raw]) return SYMBOL_ALIASES[raw];
  const stripped = raw.replace("/", "");
  if (SUPPORTED_SYMBOLS.includes(stripped)) return stripped;
  return null;
}

export function resolveTimeframeToken(input) {
  const raw = String(input || "").trim().toLowerCase().replace(/\s+/g, "");
  const map = {
    "1m": "1m", "1min": "1m", "1minute": "1m", "m1": "1m",
    "5m": "5m", "5min": "5m", "5minute": "5m", "m5": "5m",
    "15m": "15m", "15min": "15m", "15minute": "15m", "m15": "15m",
    "30m": "30m", "30min": "30m", "30minute": "30m", "m30": "30m",
    "1h": "1h", "1hr": "1h", "1hour": "1h", "60m": "1h", "h1": "1h",
    "4h": "4h", "4hr": "4h", "4hour": "4h", "240m": "4h", "h4": "4h",
    "1d": "1d", "1day": "1d", "d1": "1d", "daily": "1d", "day": "1d",
  };
  return map[raw] || null;
}

/**
 * Validate raw candle rows (from Supabase market_data or normalized OHLC arrays).
 * Returns strict closed bars plus rejection telemetry.
 */
export function validateClosedCandles(rawRows, timeframe = "1m") {
  const step = TIMEFRAME_SECONDS[timeframe] ?? 60;
  const rejected = [];
  let duplicatesRemoved = 0;
  const byTime = new Map();

  if (!Array.isArray(rawRows)) {
    return { bars: [], rejected: [{ reason: "input_not_array" }], duplicatesRemoved: 0 };
  }

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (!r) { rejected.push({ index: i, reason: "empty_row" }); continue; }

    // Support raw Supabase rows OR pre-normalized {time, open, high, low, close} objects
    const isDbRow = typeof r === "object" && "open_price" in r;
    if (isDbRow) {
      if (r.quality_status !== "valid") { rejected.push({ index: i, reason: "invalid_quality" }); continue; }
      if (r.is_delayed) { rejected.push({ index: i, reason: "delayed" }); continue; }
      if (r.raw_metadata?.closed_candle !== true) { rejected.push({ index: i, reason: "not_closed" }); continue; }
    }

    let time;
    if (isDbRow) {
      const openMeta = r.raw_metadata?.candle_open ? Date.parse(r.raw_metadata.candle_open) : NaN;
      const obs = Date.parse(r.observed_at);
      const ms = Number.isFinite(openMeta) ? openMeta : Number.isFinite(obs) ? obs - step * 1000 : NaN;
      time = Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
    } else if (Array.isArray(r)) {
      time = Number(r[0]);
    } else {
      time = Number(r.time);
    }
    if (Number.isFinite(time) && time > 1e12) time = Math.floor(time / 1000);

    const o = Number(isDbRow ? r.open_price : Array.isArray(r) ? r[1] : r.open);
    const h = Number(isDbRow ? r.high_price : Array.isArray(r) ? r[2] : r.high);
    const l = Number(isDbRow ? r.low_price : Array.isArray(r) ? r[3] : r.low);
    const c = Number(isDbRow ? r.close_price : Array.isArray(r) ? r[4] : r.close);

    if (![time, o, h, l, c].every(Number.isFinite) || o <= 0 || h <= 0 || l <= 0 || c <= 0) {
      rejected.push({ index: i, reason: "non_finite_or_non_positive" });
      continue;
    }
    if (h < Math.max(o, c, l) || l > Math.min(o, c, h)) {
      rejected.push({ index: i, reason: "ohlc_invariant_violated" });
      continue;
    }

    if (byTime.has(time)) duplicatesRemoved++;
    byTime.set(time, {
      time,
      open: o,
      high: h,
      low: l,
      close: c,
      closed: true,
      observedAt: isDbRow ? r.observed_at : new Date((time + step) * 1000).toISOString(),
    });
  }

  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  return { bars, rejected, duplicatesRemoved };
}

/**
 * Build the single authoritative MarketDataSnapshot used across chart, AI, and actions.
 */
export function buildMarketDataSnapshot({
  symbol,
  timeframe = "1m",
  provider = "Twelve Data",
  providerSymbol = null,
  quoteBasis = null,
  closedCandles = [],
  formingCandle = null,
  liveTick = null,
  fetchedAtMs = Date.now(),
  nowMs = Date.now(),
  rejectedCount = 0,
  duplicatesRemoved = 0,
}) {
  const step = TIMEFRAME_SECONDS[timeframe] ?? 60;
  const maxAgeMs = TIMEFRAME_MAX_AGE_MS[timeframe] ?? 180_000;
  const cleanClosed = normalizeBars(closedCandles).map((b) => ({ ...b, closed: true }));
  const lastClosed = cleanClosed.at(-1) ?? null;

  // Validate forming candle strictly (never allowed to corrupt closed history)
  let cleanForming = null;
  if (formingCandle && typeof formingCandle === "object") {
    const t = Number(formingCandle.time);
    const o = Number(formingCandle.open);
    const h = Number(formingCandle.high);
    const l = Number(formingCandle.low);
    const c = Number(formingCandle.close);
    if (
      [t, o, h, l, c].every(Number.isFinite) &&
      o > 0 && h >= Math.max(o, c, l) && l <= Math.min(o, c, h) &&
      (!lastClosed || t >= lastClosed.time)
    ) {
      cleanForming = {
        time: t > 1e12 ? Math.floor(t / 1000) : t,
        open: o, high: h, low: l, close: c,
        closed: false,
        partial: Boolean(formingCandle.partial),
      };
    }
  }

  // Freshness & status calculation
  const tickPrice = liveTick && Number.isFinite(Number(liveTick.price)) && Number(liveTick.price) > 0
    ? Number(liveTick.price)
    : null;
  const tickAgeMs = liveTick?.receivedAtMs ? Math.max(0, nowMs - Number(liveTick.receivedAtMs)) : Infinity;
  const hasFreshLiveTick = Boolean(tickPrice !== null && tickAgeMs <= 30_000 && (!liveTick.symbol || liveTick.symbol === symbol));

  const lastClosedCloseMs = lastClosed ? (lastClosed.time + step) * 1000 : NaN;
  const candleAgeMs = Number.isFinite(lastClosedCloseMs) ? Math.max(0, nowMs - lastClosedCloseMs) : Infinity;

  let sourceStatus = "unavailable";
  if (hasFreshLiveTick) sourceStatus = "live";
  else if (lastClosed) {
    if (candleAgeMs <= maxAgeMs) sourceStatus = "fresh";
    else if (candleAgeMs <= maxAgeMs * 2) sourceStatus = "aging";
    else sourceStatus = "stale";
  }

  const latestPrice = hasFreshLiveTick
    ? tickPrice
    : cleanForming?.close ?? lastClosed?.close ?? null;
  const latestPriceKind = hasFreshLiveTick
    ? "live_tick"
    : cleanForming
      ? "forming_candle_close"
      : lastClosed
        ? "closed_candle_close"
        : "unavailable";

  // Series fed to Lightweight Charts = closed history + optional forming candle
  const chartCandles = cleanForming
    ? (lastClosed && cleanForming.time === lastClosed.time
        ? [...cleanClosed.slice(0, -1), { ...cleanForming }]
        : [...cleanClosed, { ...cleanForming }])
    : cleanClosed;

  const upperSym = String(symbol || "").toUpperCase();
  const normProvider = String(provider || "unknown");
  const snapshotId = `${upperSym}|${timeframe}|${normProvider}|${providerSymbol || upperSym}|${lastClosed?.time ?? 0}|${cleanClosed.length}|${latestPrice ?? "na"}`;

  return {
    snapshotId,
    symbol: upperSym,
    timeframe,
    provider: normProvider,
    providerSymbol: providerSymbol ? String(providerSymbol) : upperSym,
    quoteBasis: quoteBasis ? String(quoteBasis) : null,
    sourceStatus,
    isLive: sourceStatus === "live",
    isFresh: sourceStatus === "live" || sourceStatus === "fresh",
    isStale: sourceStatus === "stale",
    closedCandles: cleanClosed,
    formingCandle: cleanForming,
    chartCandles,
    barCount: cleanClosed.length,
    lastClosedCandle: lastClosed,
    latestPrice,
    latestPriceKind,
    latestCandleTime: cleanForming?.time ?? lastClosed?.time ?? null,
    candleAgeSeconds: Number.isFinite(candleAgeMs) ? Math.round(candleAgeMs / 1000) : null,
    liveTickAgeSeconds: Number.isFinite(tickAgeMs) ? Math.round(tickAgeMs / 1000) : null,
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    validation: {
      accepted: cleanClosed.length,
      rejected: rejectedCount,
      duplicatesRemoved,
    },
  };
}

/**
 * Guard against mixing incompatible chart and analysis datasets.
 */
export function assertDataConsistency(chartSnapshot, analysisPayload) {
  if (!chartSnapshot || !analysisPayload) {
    return { consistent: false, reasons: ["Missing chart snapshot or analysis payload."] };
  }
  const reasons = [];
  if (analysisPayload.symbol && analysisPayload.symbol !== chartSnapshot.symbol) {
    reasons.push(`Symbol mismatch: chart=${chartSnapshot.symbol}, analysis=${analysisPayload.symbol}`);
  }
  const analysisProvider = analysisPayload.analysis?.source_validation?.provider || analysisPayload.provider;
  if (analysisProvider && chartSnapshot.provider) {
    const norm = (s) => String(s).toLowerCase().replace(/\s+v20$/i, "").trim();
    if (norm(analysisProvider) !== norm(chartSnapshot.provider)) {
      reasons.push(`Provider mismatch: chart=${chartSnapshot.provider}, analysis=${analysisProvider}`);
    }
  }
  const analysisProviderSym = analysisPayload.analysis?.source_validation?.provider_symbol || analysisPayload.provider_symbol;
  if (analysisProviderSym && chartSnapshot.providerSymbol && String(analysisProviderSym).toUpperCase() !== String(chartSnapshot.providerSymbol).toUpperCase()) {
    reasons.push(`Quote/instrument mismatch: chart=${chartSnapshot.providerSymbol}, analysis=${analysisProviderSym}`);
  }
  const analysisQuoteBasis = analysisPayload.analysis?.source_validation?.quote_basis || analysisPayload.quote_basis;
  if (analysisQuoteBasis && chartSnapshot.quoteBasis && String(analysisQuoteBasis).toLowerCase() !== String(chartSnapshot.quoteBasis).toLowerCase()) {
    reasons.push(`Quote basis mismatch: chart=${chartSnapshot.quoteBasis}, analysis=${analysisQuoteBasis}`);
  }
  const tfPrice = analysisPayload.analysis?.timeframes?.[chartSnapshot.timeframe]?.lastClose;
  if (Number.isFinite(tfPrice) && Number.isFinite(chartSnapshot.lastClosedCandle?.close)) {
    const diffPct = Math.abs(tfPrice - chartSnapshot.lastClosedCandle.close) / Math.max(1e-9, chartSnapshot.lastClosedCandle.close) * 100;
    if (diffPct > 1.0) {
      reasons.push(`Price divergence (${diffPct.toFixed(2)}%): chart close=${chartSnapshot.lastClosedCandle.close}, analysis close=${tfPrice}`);
    }
  }
  return { consistent: reasons.length === 0, reasons };
}

/**
 * Compact, structured AI context builder (avoids dumping giant indicator walls).
 */
export function buildCompactAIContext(snapshot, extras = {}) {
  if (!snapshot) {
    return { available: false, reason: "No market data snapshot loaded." };
  }
  const tfFrame = extras.activeAnalysis?.timeframes?.[snapshot.timeframe] ?? null;
  const recentWindow = snapshot.closedCandles.slice(-20);
  const recentCandles = recentWindow.map((b) => [b.time, b.open, b.high, b.low, b.close]);
  const recentVolume = recentWindow
    .filter((b) => Number.isFinite(b.volume) && b.volume >= 0)
    .map((b) => [b.time, b.volume]);
  const volumeMetrics = tfFrame?.indicators?.volume_based_metrics ?? {
    available: false,
    reason: "No active timeframe volume metrics are attached to this compact context.",
  };
  const consistency = extras.serverAnalysis ? assertDataConsistency(snapshot, extras.serverAnalysis) : null;

  return {
    available: snapshot.barCount > 0,
    snapshot_id: snapshot.snapshotId,
    symbol: snapshot.symbol,
    active_timeframe: snapshot.timeframe,
    layout_mode: extras.layoutMode || "single_chart",
    multi_chart_panels: extras.multiChartPanels || null,
    chart: {
      open: snapshot.barCount > 0,
      chart_symbol: snapshot.symbol,
      chart_timeframe: snapshot.timeframe,
      last_displayed_price: snapshot.latestPrice,
      latest_price_kind: snapshot.latestPriceKind,
      last_candle_time: snapshot.latestCandleTime ? new Date(snapshot.latestCandleTime * 1000).toISOString() : null,
      forming_candle: snapshot.formingCandle ? {
        time: snapshot.formingCandle.time,
        open: snapshot.formingCandle.open,
        high: snapshot.formingCandle.high,
        low: snapshot.formingCandle.low,
        close: snapshot.formingCandle.close,
        closed: false,
      } : null,
      price_source: snapshot.provider,
      provider_symbol: snapshot.providerSymbol || snapshot.symbol,
      quote_basis: snapshot.quoteBasis || null,
      feed_status: snapshot.sourceStatus,
      candle_age_seconds: snapshot.candleAgeSeconds,
      live_tick_age_seconds: snapshot.liveTickAgeSeconds,
      bar_count: snapshot.barCount,
      viewport: extras.viewport || null,
    },
    consistency_check: consistency,
    cursor: extras.cursor || null,
    recent_closed_candles_ohlc: recentCandles,
    recent_closed_candles_volume: recentVolume,
    volume_context: volumeMetrics,
    structure_summary: tfFrame && tfFrame.status === "ok" ? {
      direction: tfFrame.direction,
      trend_fallback: tfFrame.trendFallback ?? null,
      volume_based_metrics: tfFrame.indicators?.volume_based_metrics ?? null,
      bands: tfFrame.indicators?.bands ?? null,
      condition: tfFrame.marketCondition?.label ?? null,
      range_high: tfFrame.rangeHigh,
      range_low: tfFrame.rangeLow,
      equilibrium: tfFrame.midpoint,
      location: tfFrame.premiumDiscount,
      bullish_bos: Boolean(tfFrame.bullishBos),
      bearish_bos: Boolean(tfFrame.bearishBos),
      bullish_choch: Boolean(tfFrame.bullishMss),
      bearish_choch: Boolean(tfFrame.bearishMss),
      sweep_low: Boolean(tfFrame.sweepLow),
      sweep_high: Boolean(tfFrame.sweepHigh),
      atr14: tfFrame.indicators?.volatility?.atr14 ?? null,
      rsi14: tfFrame.indicators?.momentum?.rsi14 ?? null,
      ema20: tfFrame.indicators?.ema?.ema20 ?? null,
      ema50: tfFrame.indicators?.ema?.ema50 ?? null,
    } : null,
    existing_drawings: {
      user_count: Array.isArray(extras.userDrawings) ? extras.userDrawings.length : 0,
      ai_action_count: Array.isArray(extras.aiActionDrawings) ? extras.aiActionDrawings.length : 0,
      ai_action_items: Array.isArray(extras.aiActionDrawings)
        ? extras.aiActionDrawings.slice(-10).map((d) => ({
            id: d.id, type: d.type, label: d.label,
            entry: d.entry ?? null, stopLoss: d.stopLoss ?? null, takeProfit: d.takeProfit ?? null,
            price: d.price ?? null, rr: d.rr ?? null,
          }))
        : [],
    },
    action_capabilities: [
      "draw_trade_setup",
      "add_annotation",
      "remove_drawing",
      "change_timeframe",
      "switch_symbol",
      "read_candle_data",
    ],
  };
}

/**
 * Package an authoritative, single-snapshot analysis payload derived directly
 * from the active provider's normalized candles (e.g. Binance Vision crypto),
 * ensuring chart, MTF analysis, AI prompt, drawings, and consistency checks
 * all share identical source provenance, quote basis, and OHLC timestamps.
 */
export function buildSnapshotAnalysisPayload(snapshot, mtfAnalysis, tfClosedBars = {}) {
  if (!snapshot || !mtfAnalysis) {
    throw new Error("buildSnapshotAnalysisPayload requires both snapshot and mtfAnalysis.");
  }
  const ohlcCandles = {};
  const technicalIndicators = {};
  for (const [tf, bars] of Object.entries(tfClosedBars || {})) {
    if (Array.isArray(bars) && bars.length) {
      ohlcCandles[tf] = bars.slice(-60).map((b) => [b.time, b.open, b.high, b.low, b.close]);
    }
  }
  for (const [tf, frame] of Object.entries(mtfAnalysis.timeframes || {})) {
    if (frame?.indicators) technicalIndicators[tf] = frame.indicators;
  }

  return {
    ok: true,
    symbol: snapshot.symbol,
    provider: snapshot.provider,
    provider_symbol: snapshot.providerSymbol || snapshot.symbol,
    quote_basis: snapshot.quoteBasis || null,
    snapshot_id: snapshot.snapshotId,
    decision: mtfAnalysis.decision || "NO_TRADE",
    grade: mtfAnalysis.grade || "INVALID",
    score: mtfAnalysis.score ?? 0,
    data_quality: mtfAnalysis.data_quality || "partial",
    analyst_response: mtfAnalysis.narrative || "",
    ai_status: "snapshot_local",
    execution_mode: "manual_only",
    stale: false,
    created_at: new Date().toISOString(),
    analysis: {
      snapshot_id: snapshot.snapshotId,
      direction: mtfAnalysis.direction || "none",
      market_bias: mtfAnalysis.market_bias || "neutral",
      market_condition: mtfAnalysis.market_condition || null,
      confidence: mtfAnalysis.confidence ?? null,
      evidence_tier: mtfAnalysis.evidence_tier ?? null,
      missing_timeframes: mtfAnalysis.missing_timeframes || [],
      stale_timeframes: mtfAnalysis.stale_timeframes || [],
      confluences: mtfAnalysis.confluences || [],
      conflicts: mtfAnalysis.conflicts || [],
      bullish_scenario: mtfAnalysis.bullish_scenario || null,
      bearish_scenario: mtfAnalysis.bearish_scenario || null,
      setup_candidate: mtfAnalysis.setup_candidate || null,
      what_would_change: mtfAnalysis.what_would_change || null,
      confirmations: {
        ...(mtfAnalysis.confirmations || {}),
        // No economic calendar feed is attached to browser-direct crypto analysis.
        news_calendar_fresh: false,
        high_impact_news_clear: false,
      },
      source_validation: {
        provider: snapshot.provider,
        provider_symbol: snapshot.providerSymbol || snapshot.symbol,
        quote_basis: snapshot.quoteBasis || null,
        snapshot_id: snapshot.snapshotId,
        status: snapshot.sourceStatus,
        fresh_for_reference_analysis: snapshot.isFresh,
        trusted_for_trade_analysis: false,
        note: snapshot.quoteBasis
          ? `${snapshot.provider} ${snapshot.providerSymbol} (${snapshot.quoteBasis}). Economic calendar not attached to direct crypto feed.`
          : `${snapshot.provider} ${snapshot.symbol}.`,
      },
      timeframes: mtfAnalysis.timeframes || {},
      technical_indicators: technicalIndicators,
      ohlc_candles: ohlcCandles,
    },
  };
}
