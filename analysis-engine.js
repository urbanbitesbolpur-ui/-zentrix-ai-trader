import { STRATEGY_CONFIG } from "./strategy-config.js";
import { buildKnowledgeContext } from "./knowledge-modules.js";
import { buildOpportunityAssessment } from "./opportunity-engine.js";
import { evaluateDecision } from "./decision-engine.js";

/**
 * ZENTRIX AI Trading — Deterministic Market Analysis Engine (Client & Test Runtime)
 *
 * Pure, zero-dependency ES module operating strictly on supplied OHLC candles.
 * Never fabricates prices, candles, volume, or order flow. Clearly distinguishes:
 *   - confirmed structure breaks (candle close beyond swing) vs wick sweeps
 *   - observed market conditions vs possible scenarios vs confirmed setups
 *   - missing / stale timeframes vs aligned multi-timeframe hierarchy
 */

export const TIMEFRAME_ORDER = ["1d", "4h", "1h", "30m", "15m", "5m", "1m"];

export const TIMEFRAME_SECONDS = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
};

export const TIMEFRAME_MAX_AGE_MS = {
  "1m": 180_000,
  "5m": 420_000,
  "15m": 1_020_000,
  "30m": 1_920_000,
  "1h": 3_720_000,
  "4h": 15_000_000,
  "1d": 259_200_000,
};

export const TIMEFRAME_ROLES = {
  "1d": { role: "macro_context", label: "Macro Context", weight: 0.14 },
  "4h": { role: "htf_structure", label: "HTF Context", weight: 0.18 },
  "1h": { role: "directional_bias", label: "Primary Direction", weight: 0.24 },
  "30m": { role: "intermediate_bridge", label: "Intermediate Bridge", weight: 0.08 },
  "15m": { role: "setup_context", label: "Setup Context", weight: 0.16 },
  "5m": { role: "entry_confirmation", label: "Entry Trigger", weight: 0.14 },
  "1m": { role: "refinement", label: "Micro Refinement", weight: 0.06 },
};

const roundPrice = (v, digits = 6) => {
  if (!Number.isFinite(v)) return null;
  const factor = 10 ** digits;
  return Math.round(v * factor) / factor;
};

export function inferPricePrecision(price) {
  const n = Math.abs(Number(price));
  if (!Number.isFinite(n) || n === 0) return 2;
  if (n >= 1000) return 2;
  if (n >= 50) return 3;
  if (n >= 1) return 4;
  return 5;
}

export function formatPrice(price, hint = price) {
  const n = Number(price);
  if (!Number.isFinite(n)) return "—";
  const d = inferPricePrecision(hint);
  return n.toLocaleString("en-US", { minimumFractionDigits: Math.min(2, d), maximumFractionDigits: d });
}

/**
 * Normalize & strictly validate OHLC bars.
 * Accepts objects { time, open, high, low, close } or tuples [time, open, high, low, close].
 * Time is normalized to unix seconds.
 */
export function normalizeBars(input) {
  if (!Array.isArray(input)) return [];
  const parsed = [];
  for (const row of input) {
    let time, open, high, low, close, volume = null;
    if (Array.isArray(row)) {
      [time, open, high, low, close] = row.slice(0, 5).map(Number);
      volume = row.length > 5 && row[5] != null ? Number(row[5]) : null;
    } else if (row && typeof row === "object") {
      time = Number(row.time);
      open = Number(row.open ?? row.open_price);
      high = Number(row.high ?? row.high_price);
      low = Number(row.low ?? row.low_price);
      close = Number(row.close ?? row.close_price);
      const rawVolume = row.volume ?? row.quote_volume ?? row.base_volume;
      volume = rawVolume == null ? null : Number(rawVolume);
    } else {
      continue;
    }
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    if (time > 1e12) time = Math.floor(time / 1000);
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue;
    if (high < Math.max(open, close, low) || low > Math.min(open, close, high)) continue;
    parsed.push({ time, open, high, low, close, ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}) });
  }
  parsed.sort((a, b) => a.time - b.time);
  const deduped = [];
  for (const bar of parsed) {
    if (!deduped.length || deduped[deduped.length - 1].time !== bar.time) {
      deduped.push(bar);
    } else {
      deduped[deduped.length - 1] = bar;
    }
  }
  return deduped;
}

// ---------------------------------------------------------------------------
// Core Technical Indicators (focused, non-redundant)
// ---------------------------------------------------------------------------

export function emaSeries(values, period) {
  const out = Array(values.length).fill(null);
  if (!Array.isArray(values) || values.length < period || period < 1) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  out[period - 1] = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function rsiSeries(values, period = 14) {
  const out = Array(values.length).fill(null);
  if (!Array.isArray(values) || values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(0, diff)) / period;
    loss = (loss * (period - 1) + Math.max(0, -diff)) / period;
    out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export function atrSeries(bars, period = 14) {
  const out = Array(bars.length).fill(null);
  if (bars.length <= period) return out;
  const trs = [0];
  for (let i = 1; i < bars.length; i++) {
    const c = bars[i];
    const p = bars[i - 1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += trs[i];
  atr /= period;
  out[period] = atr;
  for (let i = period + 1; i < bars.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    out[i] = atr;
  }
  return out;
}

/**
 * Exchange-reported candle volume only; this is not bid/ask delta, DOM, or CVD.
 */
export function computeVolumeMetrics(bars, period = STRATEGY_CONFIG.indicators.volumeAveragePeriod) {
  const window = bars.slice(-period);
  if (window.length < period || !window.every((b) => Number.isFinite(b.volume) && b.volume >= 0)) {
    return { available: false, source: null, volumeSma: null, relativeVolume: null,
      reason: `At least ${period} consecutive candles with reported volume are required; this feed may be OHLC-only.` };
  }
  const volumes = window.map((b) => b.volume);
  const volumeSma = volumes.reduce((sum, value) => sum + value, 0) / period;
  const latestVolume = volumes.at(-1);
  let obvWindow = 0;
  for (let i = 1; i < window.length; i++) {
    if (window[i].close > window[i - 1].close) obvWindow += window[i].volume;
    else if (window[i].close < window[i - 1].close) obvWindow -= window[i].volume;
  }
  return {
    available: true,
    source: "exchange_reported_candle_volume",
    latestVolume: roundPrice(latestVolume, 4),
    volumeSma: roundPrice(volumeSma, 4),
    relativeVolume: volumeSma > 0 ? roundPrice(latestVolume / volumeSma, 3) : null,
    obvWindow: roundPrice(obvWindow, 4),
    limitations: "Candle volume is not order-flow delta, DOM liquidity, or verified institutional activity.",
  };
}

export function computePriceBands(bars) {
  const { bollingerPeriod, bollingerStandardDeviations, donchianPeriod } = STRATEGY_CONFIG.indicators;
  const out = { bollinger20: null, donchian20: null };
  if (bars.length >= bollingerPeriod) {
    const window = bars.slice(-bollingerPeriod);
    const mean = window.reduce((sum, b) => sum + b.close, 0) / bollingerPeriod;
    const variance = window.reduce((sum, b) => sum + (b.close - mean) ** 2, 0) / bollingerPeriod;
    const deviation = Math.sqrt(variance);
    const width = bollingerStandardDeviations * deviation;
    out.bollinger20 = { period: bollingerPeriod, standardDeviations: bollingerStandardDeviations,
      middle: roundPrice(mean, 6), upper: roundPrice(mean + width, 6), lower: roundPrice(mean - width, 6) };
  }
  if (bars.length >= donchianPeriod) {
    const window = bars.slice(-donchianPeriod);
    out.donchian20 = { period: donchianPeriod,
      high: roundPrice(Math.max(...window.map((b) => b.high)), 6),
      low: roundPrice(Math.min(...window.map((b) => b.low)), 6) };
  }
  return out;
}

export function computeIndicators(bars) {
  if (!bars.length) return { status: "insufficient_data" };
  const closes = bars.map((b) => b.close);
  const ema20 = emaSeries(closes, 20);
  const ema50 = emaSeries(closes, 50);
  const ema200 = emaSeries(closes, 200);
  const rsi14Series = rsiSeries(closes, 14);
  const atr14Series = atrSeries(bars, 14);
  const volumeMetrics = computeVolumeMetrics(bars);
  const priceBands = computePriceBands(bars);

  const lastE20 = ema20.at(-1) ?? null;
  const lastE50 = ema50.at(-1) ?? null;
  const lastE200 = ema200.at(-1) ?? null;
  const prevE20 = ema20.length >= 4 ? ema20.at(-4) : null;
  const lastClose = closes.at(-1);
  const lastRsi = rsi14Series.at(-1) ?? null;
  const lastAtr = atr14Series.at(-1) ?? null;

  // Volatility regime comparing latest ATR14 vs average of prior 20 ATR values
  const recentAtrs = atr14Series.slice(-21, -1).filter((v) => Number.isFinite(v));
  const avgAtr = recentAtrs.length >= 5 ? recentAtrs.reduce((a, b) => a + b, 0) / recentAtrs.length : lastAtr;
  const atrRatio = lastAtr && avgAtr > 0 ? lastAtr / avgAtr : 1;
  const volatilityRegime = lastAtr == null
    ? "unknown"
    : atrRatio >= 1.35 ? "high_expanding"
    : atrRatio >= 1.1 ? "elevated"
    : atrRatio <= 0.72 ? "low_compressed"
    : "normal";

  // ADX 14 (trend strength)
  let adx14 = null;
  let plusDi14 = null;
  let minusDi14 = null;
  if (bars.length >= 29) {
    const trs = [], pms = [], mms = [];
    for (let i = 1; i < bars.length; i++) {
      const c = bars[i], p = bars[i - 1];
      trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
      const up = c.high - p.high, down = p.low - c.low;
      pms.push(up > down && up > 0 ? up : 0);
      mms.push(down > up && down > 0 ? down : 0);
    }
    let trS = trs.slice(0, 14).reduce((a, b) => a + b, 0);
    let pmS = pms.slice(0, 14).reduce((a, b) => a + b, 0);
    let mmS = mms.slice(0, 14).reduce((a, b) => a + b, 0);
    const dxs = [];
    for (let i = 13; i < trs.length; i++) {
      if (i > 13) {
        trS = trS - trS / 14 + trs[i];
        pmS = pmS - pmS / 14 + pms[i];
        mmS = mmS - mmS / 14 + mms[i];
      }
      const pdi = trS > 0 ? (100 * pmS) / trS : 0;
      const mdi = trS > 0 ? (100 * mmS) / trS : 0;
      plusDi14 = pdi;
      minusDi14 = mdi;
      dxs.push(pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0);
    }
    if (dxs.length >= 14) {
      adx14 = dxs.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
      for (let i = 14; i < dxs.length; i++) adx14 = (adx14 * 13 + dxs[i]) / 14;
    }
  }

  // MACD 12/26/9
  const e12 = emaSeries(closes, 12);
  const e26 = emaSeries(closes, 26);
  const macdLineSeries = [];
  for (let i = 0; i < closes.length; i++) {
    if (e12[i] !== null && e26[i] !== null) macdLineSeries.push(e12[i] - e26[i]);
  }
  const macdSigSeries = emaSeries(macdLineSeries, 9);
  const macdLine = macdLineSeries.at(-1) ?? null;
  const macdSignal = macdSigSeries.at(-1) ?? null;
  const macdHist = macdLine !== null && macdSignal !== null ? macdLine - macdSignal : null;
  const macdPrevHist = macdLineSeries.length >= 2 && macdSigSeries.at(-2) != null
    ? macdLineSeries.at(-2) - macdSigSeries.at(-2)
    : null;

  // EMA Trend summary
  let emaTrend = "insufficient_history";
  if (lastE20 !== null && lastE50 !== null) {
    if (lastE20 > lastE50 && lastClose > lastE20) emaTrend = "bullish";
    else if (lastE20 < lastE50 && lastClose < lastE20) emaTrend = "bearish";
    else emaTrend = "mixed";
  }

  // RSI Divergence on last 2 confirmed swings
  const divPivotsH = [];
  const divPivotsL = [];
  for (let i = 2; i < bars.length - 2; i++) {
    const r = rsi14Series[i];
    if (r === null) continue;
    const b = bars[i];
    if (bars[i - 1].high < b.high && bars[i - 2].high < b.high && bars[i + 1].high <= b.high && bars[i + 2].high <= b.high) {
      divPivotsH.push({ time: b.time, price: b.high, rsi: roundPrice(r, 2) });
    }
    if (bars[i - 1].low > b.low && bars[i - 2].low > b.low && bars[i + 1].low >= b.low && bars[i + 2].low >= b.low) {
      divPivotsL.push({ time: b.time, price: b.low, rsi: roundPrice(r, 2) });
    }
  }
  let rsiDivergence = { status: "none" };
  if (divPivotsH.length >= 2) {
    const [a, b] = divPivotsH.slice(-2);
    if (b.price > a.price && b.rsi < a.rsi - 1.5) {
      rsiDivergence = { status: "potential_bearish_divergence", previous: a, recent: b };
    }
  }
  if (rsiDivergence.status === "none" && divPivotsL.length >= 2) {
    const [a, b] = divPivotsL.slice(-2);
    if (b.price < a.price && b.rsi > a.rsi + 1.5) {
      rsiDivergence = { status: "potential_bullish_divergence", previous: a, recent: b };
    }
  }

  const momentumState = lastRsi == null
    ? "unknown"
    : lastRsi >= 70 ? "overbought_strong_bull"
    : lastRsi >= 55 ? "bullish"
    : lastRsi <= 30 ? "oversold_strong_bear"
    : lastRsi <= 45 ? "bearish"
    : "neutral";

  return {
    status: "computed_from_validated_ohlc",
    ema: {
      ema20: roundPrice(lastE20, 6),
      ema50: roundPrice(lastE50, 6),
      ema200: roundPrice(lastE200, 6),
      ema20_slope: lastE20 !== null && prevE20 !== null ? (lastE20 > prevE20 ? "rising" : lastE20 < prevE20 ? "falling" : "flat") : "unknown",
      trend: emaTrend,
    },
    momentum: {
      rsi14: roundPrice(lastRsi, 2),
      rsi_state: momentumState,
      rsi14_divergence: rsiDivergence,
      macd: macdLine !== null && macdSignal !== null ? {
        line: roundPrice(macdLine, 6),
        signal: roundPrice(macdSignal, 6),
        histogram: roundPrice(macdHist, 6),
        accelerating: macdPrevHist !== null ? Math.abs(macdHist) > Math.abs(macdPrevHist) : null,
      } : null,
    },
    volatility: {
      atr14: roundPrice(lastAtr, 6),
      atr_ratio: roundPrice(atrRatio, 2),
      regime: volatilityRegime,
      adx14: roundPrice(adx14, 2),
      plus_di14: roundPrice(plusDi14, 2),
      minus_di14: roundPrice(minusDi14, 2),
    },
    volume_based_metrics: volumeMetrics,
    bands: priceBands,
    _series: { atr14: atr14Series, ema20, ema50 },
  };
}

// ---------------------------------------------------------------------------
// Swing Pivots & Market Structure (HH/HL/LH/LL, BOS vs Wick, CHoCH/MSS)
// ---------------------------------------------------------------------------

export function detectSwingPivots(bars, left = 2, right = 2) {
  const highs = [];
  const lows = [];
  if (bars.length < left + right + 1) return { highs, lows, sequence: [], confirmationBars: right };
  for (let i = left; i < bars.length - right; i++) {
    const b = bars[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (j < i) {
        if (bars[j].high >= b.high) isHigh = false;
        if (bars[j].low <= b.low) isLow = false;
      } else {
        if (bars[j].high > b.high) isHigh = false;
        if (bars[j].low < b.low) isLow = false;
      }
      if (!isHigh && !isLow) break;
    }
    if (isHigh) highs.push({ index: i, time: b.time, price: b.high, kind: "high" });
    if (isLow) lows.push({ index: i, time: b.time, price: b.low, kind: "low" });
  }

  // Label HH / LH / EQH and HL / LL / EQL relative to prior swing
  const avgRange = bars.slice(-30).reduce((s, b) => s + (b.high - b.low), 0) / Math.max(1, Math.min(30, bars.length));
  const eqTol = Math.max(avgRange * 0.22, bars.at(-1).close * 0.0005);

  const labelSeries = (list, isHigh) => list.map((p, idx) => {
    if (idx === 0) return { ...p, label: isHigh ? "SH" : "SL" };
    const prev = list[idx - 1];
    const diff = p.price - prev.price;
    if (Math.abs(diff) <= eqTol) return { ...p, label: isHigh ? "EQH" : "EQL" };
    if (isHigh) return { ...p, label: diff > 0 ? "HH" : "LH" };
    return { ...p, label: diff > 0 ? "HL" : "LL" };
  });

  const labeledHighs = labelSeries(highs, true);
  const labeledLows = labelSeries(lows, false);
  const sequence = [...labeledHighs, ...labeledLows].sort((a, b) => a.index - b.index || (a.kind === "high" ? -1 : 1));
  return { highs: labeledHighs, lows: labeledLows, sequence, eqTolerance: eqTol, confirmationBars: right };
}

/**
 * Scan recent closed bars against confirmed prior swings to distinguish:
 *   - confirmed close-through BOS (continuation)
 *   - confirmed close-through CHoCH / MSS (reversal)
 *   - temporary wick sweep (wick beyond, close back inside)
 */
export function detectStructureEvents(bars, pivots, atrValue) {
  const events = [];
  const sweeps = [];
  const wickPenetrations = [];
  if (bars.length < 6) return { events, sweeps, wickPenetrations, trendState: "unknown" };

  const allHighs = pivots.highs;
  const allLows = pivots.lows;
  let trendState = "unknown";
  const brokenHighIdx = new Set();
  const brokenLowIdx = new Set();
  const sweptHighIdx = new Set();
  const sweptLowIdx = new Set();

  // A pivot is knowable only after its right-side confirmation bars have closed.
  const confirmationBars = Number.isInteger(pivots.confirmationBars) ? pivots.confirmationBars : 2;
  // Walk through bars in chronological order
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    // Find latest confirmed swing high/low formed strictly before bar i
    const confirmedThrough = i - confirmationBars;
    const availH = allHighs.filter((h) => h.index <= confirmedThrough && !brokenHighIdx.has(h.index));
    const availL = allLows.filter((l) => l.index <= confirmedThrough && !brokenLowIdx.has(l.index));
    const lastH = availH.at(-1);
    const lastL = availL.at(-1);

    // Update rolling prior swing trend before evaluating breaks
    const twoH = allHighs.filter((h) => h.index <= confirmedThrough).slice(-2);
    const twoL = allLows.filter((l) => l.index <= confirmedThrough).slice(-2);
    if (twoH.length === 2 && twoL.length === 2) {
      const progressionFloor = Math.max(
        (Number.isFinite(atrValue) ? atrValue : 0) * STRATEGY_CONFIG.trendFallback.minimumSwingProgressionAtr,
        (pivots.eqTolerance ?? 0) * 0.5
      );
      const highDelta = twoH[1].price - twoH[0].price;
      const lowDelta = twoL[1].price - twoL[0].price;
      if (highDelta > progressionFloor && lowDelta > progressionFloor) trendState = "bullish";
      else if (highDelta < -progressionFloor && lowDelta < -progressionFloor) trendState = "bearish";
    }

    if (lastH) {
      if (bar.close > lastH.price) {
        const isReversal = trendState === "bearish";
        const body = Math.abs(bar.close - bar.open);
        const displacement = atrValue ? body >= atrValue * 0.9 : false;
        events.push({
          type: isReversal ? "CHoCH" : "BOS",
          direction: "buy",
          confirmed: true,
          breakType: "candle_close",
          displacement,
          index: i,
          time: bar.time,
          price: lastH.price,
          closePrice: bar.close,
          swingTime: lastH.time,
          evidence: `${isReversal ? "Bullish CHoCH/MSS" : "Bullish BOS"}: candle closed at ${roundPrice(bar.close)} above confirmed swing high ${roundPrice(lastH.price)}${displacement ? " with displacement" : ""}.`,
        });
        brokenHighIdx.add(lastH.index);
        trendState = "bullish";
      } else if (bar.high > lastH.price && bar.close <= lastH.price && !sweptHighIdx.has(lastH.index)) {
        const ev = {
          type: "BSL_SWEEP",
          direction: "sell",
          confirmed: true,
          breakType: "wick_only",
          index: i,
          time: bar.time,
          price: lastH.price,
          wickExtreme: bar.high,
          closePrice: bar.close,
          swingTime: lastH.time,
          evidence: `Temporary wick above swing high ${roundPrice(lastH.price)} (high ${roundPrice(bar.high)}), closed back inside at ${roundPrice(bar.close)} — NOT a confirmed BOS.`,
        };
        sweeps.push(ev);
        wickPenetrations.push(ev);
        sweptHighIdx.add(lastH.index);
      }
    }

    if (lastL) {
      if (bar.close < lastL.price) {
        const isReversal = trendState === "bullish";
        const body = Math.abs(bar.close - bar.open);
        const displacement = atrValue ? body >= atrValue * 0.9 : false;
        events.push({
          type: isReversal ? "CHoCH" : "BOS",
          direction: "sell",
          confirmed: true,
          breakType: "candle_close",
          displacement,
          index: i,
          time: bar.time,
          price: lastL.price,
          closePrice: bar.close,
          swingTime: lastL.time,
          evidence: `${isReversal ? "Bearish CHoCH/MSS" : "Bearish BOS"}: candle closed at ${roundPrice(bar.close)} below confirmed swing low ${roundPrice(lastL.price)}${displacement ? " with displacement" : ""}.`,
        });
        brokenLowIdx.add(lastL.index);
        trendState = "bearish";
      } else if (bar.low < lastL.price && bar.close >= lastL.price && !sweptLowIdx.has(lastL.index)) {
        const ev = {
          type: "SSL_SWEEP",
          direction: "buy",
          confirmed: true,
          breakType: "wick_only",
          index: i,
          time: bar.time,
          price: lastL.price,
          wickExtreme: bar.low,
          closePrice: bar.close,
          swingTime: lastL.time,
          evidence: `Temporary wick below swing low ${roundPrice(lastL.price)} (low ${roundPrice(bar.low)}), closed back inside at ${roundPrice(bar.close)} — NOT a confirmed BOS.`,
        };
        sweeps.push(ev);
        wickPenetrations.push(ev);
        sweptLowIdx.add(lastL.index);
      }
    }
  }

  return { events, sweeps, wickPenetrations, trendState };
}

// ---------------------------------------------------------------------------
// ICT / Smart Money Concepts: EQH/EQL, Liquidity Pools, FVGs, OBs, Inducement
// ---------------------------------------------------------------------------

export function detectLiquidityPools(bars, pivots, eqTolerance) {
  const pools = [];
  const lastPrice = bars.at(-1)?.close ?? 0;

  // Equal Highs (buy-side liquidity clusters)
  const cluster = (items, side) => {
    const used = new Set();
    for (let i = 0; i < items.length; i++) {
      if (used.has(i)) continue;
      const group = [items[i]];
      used.add(i);
      for (let j = i + 1; j < items.length; j++) {
        if (used.has(j)) continue;
        if (Math.abs(items[j].price - items[i].price) <= eqTolerance) {
          group.push(items[j]);
          used.add(j);
        }
      }
      if (group.length >= 2) {
        const level = side === "BSL"
          ? Math.max(...group.map((g) => g.price))
          : Math.min(...group.map((g) => g.price));
        const firstTime = group[0].time;
        const latestIdx = Math.max(...group.map((g) => g.index));
        const laterBars = bars.slice(latestIdx + 1);
        const swept = side === "BSL"
          ? laterBars.some((b) => b.high > level)
          : laterBars.some((b) => b.low < level);
        pools.push({
          kind: side === "BSL" ? "EQH" : "EQL",
          side,
          direction: side === "BSL" ? "sell" : "buy",
          price: roundPrice(level, 6),
          touches: group.length,
          startTime: firstTime,
          status: swept ? "swept" : "active",
          distancePct: lastPrice > 0 ? roundPrice(((level - lastPrice) / lastPrice) * 100, 3) : null,
          evidence: `${group.length} equal ${side === "BSL" ? "highs" : "lows"} clustered near ${roundPrice(level)} (resting ${side} liquidity pool; ${swept ? "already swept" : "untested"}).`,
        });
      }
    }
  };

  cluster(pivots.highs.slice(-10), "BSL");
  cluster(pivots.lows.slice(-10), "SSL");

  // Also include latest untested swing high & swing low
  const recentHigh = pivots.highs.at(-1);
  if (recentHigh) {
    const swept = bars.slice(recentHigh.index + 1).some((b) => b.high > recentHigh.price);
    pools.push({
      kind: "BSL",
      side: "BSL",
      direction: "sell",
      price: roundPrice(recentHigh.price, 6),
      touches: 1,
      startTime: recentHigh.time,
      status: swept ? "swept" : "active",
      distancePct: lastPrice > 0 ? roundPrice(((recentHigh.price - lastPrice) / lastPrice) * 100, 3) : null,
      evidence: `Prior confirmed swing high (${recentHigh.label}) at ${roundPrice(recentHigh.price)}${swept ? " — already swept" : " — buy-side liquidity reference"}.`,
    });
  }
  const recentLow = pivots.lows.at(-1);
  if (recentLow) {
    const swept = bars.slice(recentLow.index + 1).some((b) => b.low < recentLow.price);
    pools.push({
      kind: "SSL",
      side: "SSL",
      direction: "buy",
      price: roundPrice(recentLow.price, 6),
      touches: 1,
      startTime: recentLow.time,
      status: swept ? "swept" : "active",
      distancePct: lastPrice > 0 ? roundPrice(((recentLow.price - lastPrice) / lastPrice) * 100, 3) : null,
      evidence: `Prior confirmed swing low (${recentLow.label}) at ${roundPrice(recentLow.price)}${swept ? " — already swept" : " — sell-side liquidity reference"}.`,
    });
  }

  return pools.sort((a, b) => Math.abs((a.distancePct ?? 999)) - Math.abs((b.distancePct ?? 999)));
}

export function detectFVGs(bars, atrValue, maxCount = 6) {
  const results = [];
  const start = Math.max(2, bars.length - 80);
  const minGap = atrValue ? atrValue * 0.1 : 0;

  for (let i = start; i < bars.length; i++) {
    const a = bars[i - 2];
    const mid = bars[i - 1];
    const c = bars[i];
    const displacement = atrValue ? Math.abs(mid.close - mid.open) >= atrValue * 1.1 : true;

    if (a.high < c.low && c.low - a.high >= minGap) {
      const low = a.high;
      const high = c.low;
      const ce = (low + high) / 2;
      const later = bars.slice(i + 1);
      const invalidated = later.some((b) => b.close < low);
      const filled = later.some((b) => b.low <= low);
      const touched = later.some((b) => b.low <= high);
      const status = invalidated ? "invalidated" : filled ? "mitigated" : touched ? "partially_mitigated" : "active";
      results.push({
        direction: "buy",
        low: roundPrice(low, 6),
        high: roundPrice(high, 6),
        ce: roundPrice(ce, 6),
        startTime: a.time,
        midTime: mid.time,
        displacement,
        status,
        index: i,
        evidence: `Bullish 3-candle FVG (${roundPrice(low)}–${roundPrice(high)}, CE ${roundPrice(ce)})${displacement ? " with displacement" : ""}. Status: ${status}.`,
      });
    } else if (a.low > c.high && a.low - c.high >= minGap) {
      const low = c.high;
      const high = a.low;
      const ce = (low + high) / 2;
      const later = bars.slice(i + 1);
      const invalidated = later.some((b) => b.close > high);
      const filled = later.some((b) => b.high >= high);
      const touched = later.some((b) => b.high >= low);
      const status = invalidated ? "invalidated" : filled ? "mitigated" : touched ? "partially_mitigated" : "active";
      results.push({
        direction: "sell",
        low: roundPrice(low, 6),
        high: roundPrice(high, 6),
        ce: roundPrice(ce, 6),
        startTime: a.time,
        midTime: mid.time,
        displacement,
        status,
        index: i,
        evidence: `Bearish 3-candle FVG (${roundPrice(low)}–${roundPrice(high)}, CE ${roundPrice(ce)})${displacement ? " with displacement" : ""}. Status: ${status}.`,
      });
    }
  }

  // Prioritize active & partially mitigated, most recent first
  const active = results.filter((z) => z.status === "active" || z.status === "partially_mitigated").slice(-maxCount);
  const recentMitigated = results.filter((z) => z.status === "mitigated" || z.status === "invalidated").slice(-2);
  return { active, recent: [...active, ...recentMitigated], all: results };
}

export function detectOrderBlocks(bars, events, maxCount = 4) {
  const results = [];
  const seenStart = new Set();

  for (let eIdx = events.length - 1; eIdx >= 0 && results.length < maxCount + 2; eIdx--) {
    const ev = events[eIdx];
    const searchFrom = Math.max(0, ev.index - 10);
    let obIdx = -1;
    for (let i = ev.index - 1; i >= searchFrom; i--) {
      const opposing = ev.direction === "buy" ? bars[i].close < bars[i].open : bars[i].close > bars[i].open;
      if (opposing) {
        obIdx = i;
        break;
      }
    }
    if (obIdx < 0 || seenStart.has(bars[obIdx].time)) continue;
    seenStart.add(bars[obIdx].time);
    const ob = bars[obIdx];
    const later = bars.slice(ev.index + 1);
    const invalidated = ev.direction === "buy"
      ? later.some((b) => b.close < ob.low)
      : later.some((b) => b.close > ob.high);
    const tested = ev.direction === "buy"
      ? later.some((b) => b.low <= ob.high)
      : later.some((b) => b.high >= ob.low);
    const status = invalidated ? "invalidated" : tested ? "mitigated" : "active";
    results.push({
      direction: ev.direction,
      low: roundPrice(ob.low, 6),
      high: roundPrice(ob.high, 6),
      mean: roundPrice((ob.low + ob.high) / 2, 6),
      startTime: ob.time,
      triggerEvent: ev.type,
      displacement: ev.displacement,
      status,
      evidence: `${ev.direction === "buy" ? "Bullish" : "Bearish"} OB (${roundPrice(ob.low)}–${roundPrice(ob.high)}): last opposing candle prior to ${ev.type}${ev.displacement ? " with displacement" : ""}. Status: ${status}.`,
    });
  }

  return {
    active: results.filter((z) => z.status !== "invalidated").slice(0, maxCount),
    all: results,
  };
}

export function detectDealingRange(bars, lookback = 40) {
  const slice = bars.slice(-Math.max(10, Math.min(lookback, bars.length)));
  if (!slice.length) return null;
  const high = Math.max(...slice.map((b) => b.high));
  const low = Math.min(...slice.map((b) => b.low));
  const span = high - low;
  const equilibrium = (high + low) / 2;
  const lastClose = bars.at(-1).close;
  const pct = span > 0 ? (lastClose - low) / span : 0.5;
  const zone = pct > 0.52 ? "premium" : pct < 0.48 ? "discount" : "equilibrium";
  return {
    high: roundPrice(high, 6),
    low: roundPrice(low, 6),
    equilibrium: roundPrice(equilibrium, 6),
    startTime: slice[0].time,
    positionPct: roundPrice(pct * 100, 1),
    zone,
    oteBuyZone: { low: roundPrice(high - span * 0.786, 6), high: roundPrice(high - span * 0.618, 6) },
    oteSellZone: { low: roundPrice(low + span * 0.618, 6), high: roundPrice(low + span * 0.786, 6) },
  };
}

export function detectInducement(bars, pivots, direction) {
  if (!direction || direction === "none") return null;
  if (direction === "buy" && pivots.lows.length >= 2) {
    const newer = pivots.lows.at(-1);
    const older = pivots.lows.at(-2);
    const swept = bars.slice(newer.index + 1).some((b) => b.low < newer.price);
    if (newer.price > older.price && !swept) {
      return {
        direction: "buy",
        price: roundPrice(newer.price, 6),
        time: newer.time,
        status: "heuristic",
        evidence: `Potential inducement low at ${roundPrice(newer.price)} (minor higher low resting above prior swing low ${roundPrice(older.price)}). Heuristic only.`,
      };
    }
  }
  if (direction === "sell" && pivots.highs.length >= 2) {
    const newer = pivots.highs.at(-1);
    const older = pivots.highs.at(-2);
    const swept = bars.slice(newer.index + 1).some((b) => b.high > newer.price);
    if (newer.price < older.price && !swept) {
      return {
        direction: "sell",
        price: roundPrice(newer.price, 6),
        time: newer.time,
        status: "heuristic",
        evidence: `Potential inducement high at ${roundPrice(newer.price)} (minor lower high resting below prior swing high ${roundPrice(older.price)}). Heuristic only.`,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Price Action: Candlestick Patterns, S/R Clusters, Trendlines, Breakouts
// ---------------------------------------------------------------------------

export function detectCandlestickPatterns(bars, atrValue) {
  const patterns = [];
  if (bars.length < 3) return patterns;
  const c = bars.at(-1);
  const p = bars.at(-2);
  const range = c.high - c.low;
  const body = Math.abs(c.close - c.open);
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const pBody = Math.abs(p.close - p.open);
  const bullish = c.close > c.open;
  const bearish = c.close < c.open;
  const pBull = p.close > p.open;
  const pBear = p.close < p.open;

  if (range > 0) {
    if (bullish && pBear && c.close >= p.open && c.open <= p.close && body > pBody * 1.05) {
      patterns.push({ name: "Bullish Engulfing", direction: "buy", time: c.time, price: c.low, evidence: "Closed candle body fully engulfed prior bearish candle body." });
    }
    if (bearish && pBull && c.open >= p.close && c.close <= p.open && body > pBody * 1.05) {
      patterns.push({ name: "Bearish Engulfing", direction: "sell", time: c.time, price: c.high, evidence: "Closed candle body fully engulfed prior bullish candle body." });
    }
    if (lowerWick >= body * 2 && upperWick <= range * 0.25 && lowerWick >= range * 0.55) {
      patterns.push({ name: "Bullish Pin Bar / Rejection", direction: "buy", time: c.time, price: c.low, evidence: `Long lower wick (${roundPrice((lowerWick / range) * 100, 0)}% of range) showing lower-price rejection.` });
    }
    if (upperWick >= body * 2 && lowerWick <= range * 0.25 && upperWick >= range * 0.55) {
      patterns.push({ name: "Bearish Pin Bar / Rejection", direction: "sell", time: c.time, price: c.high, evidence: `Long upper wick (${roundPrice((upperWick / range) * 100, 0)}% of range) showing higher-price rejection.` });
    }
    if (body <= range * 0.12) {
      patterns.push({ name: "Doji / Indecision", direction: "neutral", time: c.time, price: c.close, evidence: "Very small body relative to total candle range signals balance/indecision." });
    }
    if (c.high <= p.high && c.low >= p.low) {
      patterns.push({ name: "Inside Bar", direction: "neutral", time: c.time, price: c.close, evidence: "Price consolidated fully inside the prior candle's high-low range." });
    }
    if (atrValue && body >= atrValue * 1.35) {
      patterns.push({
        name: bullish ? "Bullish Displacement Candle" : "Bearish Displacement Candle",
        direction: bullish ? "buy" : "sell",
        time: c.time,
        price: c.close,
        evidence: `Candle body (${roundPrice(body)}) is ≥1.35× ATR14 (${roundPrice(atrValue)}), signaling impulsive participation.`,
      });
    }
  }
  return patterns;
}

export function detectSupportResistance(bars, pivots, atrValue) {
  const candidates = [
    ...pivots.highs.map((p) => ({ price: p.price, time: p.time, kind: "resistance" })),
    ...pivots.lows.map((p) => ({ price: p.price, time: p.time, kind: "support" })),
  ];
  if (!candidates.length) return [];
  const lastPrice = bars.at(-1).close;
  const tol = Math.max((atrValue || 0) * 0.45, lastPrice * 0.0012);

  const clusters = [];
  for (const pt of candidates) {
    const match = clusters.find((cl) => Math.abs(cl.center - pt.price) <= tol);
    if (match) {
      match.points.push(pt);
      match.center = match.points.reduce((s, x) => s + x.price, 0) / match.points.length;
      match.low = Math.min(match.low, pt.price);
      match.high = Math.max(match.high, pt.price);
      match.firstTime = Math.min(match.firstTime, pt.time);
      match.lastTime = Math.max(match.lastTime, pt.time);
    } else {
      clusters.push({
        center: pt.price,
        low: pt.price,
        high: pt.price,
        firstTime: pt.time,
        lastTime: pt.time,
        points: [pt],
      });
    }
  }

  return clusters
    .map((cl) => {
      const role = cl.center >= lastPrice ? "resistance" : "support";
      const touches = cl.points.length;
      return {
        role,
        price: roundPrice(cl.center, 6),
        zoneLow: roundPrice(cl.low - tol * 0.2, 6),
        zoneHigh: roundPrice(cl.high + tol * 0.2, 6),
        touches,
        strength: touches >= 3 ? "strong" : touches === 2 ? "moderate" : "minor",
        startTime: cl.firstTime,
        lastTime: cl.lastTime,
        distancePct: roundPrice(((cl.center - lastPrice) / lastPrice) * 100, 3),
        evidence: `${touches}-touch ${role} zone near ${roundPrice(cl.center)}.`,
      };
    })
    .filter((z) => z.touches >= 2)
    .sort((a, b) => b.touches - a.touches || Math.abs(a.distancePct) - Math.abs(b.distancePct))
    .slice(0, 6);
}

export function detectTrendlines(pivots) {
  const lines = [];
  const lastH = pivots.highs.slice(-3);
  if (lastH.length >= 2) {
    const a = lastH.at(-2);
    const b = lastH.at(-1);
    const slope = b.price < a.price ? "descending" : b.price > a.price ? "ascending" : "flat";
    lines.push({
      id: `tl-high-${a.time}-${b.time}`,
      kind: slope === "descending" ? "resistance_trendline" : "rising_highs_line",
      direction: slope === "descending" ? "sell" : "neutral",
      p1: { time: a.time, price: roundPrice(a.price, 6) },
      p2: { time: b.time, price: roundPrice(b.price, 6) },
      slope,
      label: slope === "descending" ? "Descending Resistance TL" : slope === "ascending" ? "Rising Highs TL" : "Horizontal Resistance",
      evidence: `Connects confirmed swing highs ${a.label} (${roundPrice(a.price)}) → ${b.label} (${roundPrice(b.price)}).`,
    });
  }
  const lastL = pivots.lows.slice(-3);
  if (lastL.length >= 2) {
    const a = lastL.at(-2);
    const b = lastL.at(-1);
    const slope = b.price > a.price ? "ascending" : b.price < a.price ? "descending" : "flat";
    lines.push({
      id: `tl-low-${a.time}-${b.time}`,
      kind: slope === "ascending" ? "support_trendline" : "falling_lows_line",
      direction: slope === "ascending" ? "buy" : "neutral",
      p1: { time: a.time, price: roundPrice(a.price, 6) },
      p2: { time: b.time, price: roundPrice(b.price, 6) },
      slope,
      label: slope === "ascending" ? "Ascending Support TL" : slope === "descending" ? "Falling Lows TL" : "Horizontal Support",
      evidence: `Connects confirmed swing lows ${a.label} (${roundPrice(a.price)}) → ${b.label} (${roundPrice(b.price)}).`,
    });
  }
  return lines;
}

export function detectBreakoutRetest(bars, srZones) {
  if (bars.length < 6 || !srZones.length) return { status: "none", detail: null };
  const last = bars.at(-1);
  const recent = bars.slice(-6, -1);
  for (const z of srZones) {
    const wasBelow = recent.slice(0, 3).every((b) => b.close < z.zoneLow);
    const brokeAbove = recent.some((b) => b.close > z.zoneHigh);
    if (wasBelow && brokeAbove) {
      if (last.low <= z.zoneHigh && last.close >= z.zoneLow) {
        return { status: "bullish_retest", level: z.price, direction: "buy", detail: `Price broke above ${roundPrice(z.price)} and is retesting it as support.` };
      }
      if (last.close < z.zoneLow) {
        return { status: "false_breakout_high", level: z.price, direction: "sell", detail: `Breakout above ${roundPrice(z.price)} failed; closed back below (potential bull trap).` };
      }
      return { status: "bullish_breakout", level: z.price, direction: "buy", detail: `Confirmed close breakout above ${roundPrice(z.price)}.` };
    }
    const wasAbove = recent.slice(0, 3).every((b) => b.close > z.zoneHigh);
    const brokeBelow = recent.some((b) => b.close < z.zoneLow);
    if (wasAbove && brokeBelow) {
      if (last.high >= z.zoneLow && last.close <= z.zoneHigh) {
        return { status: "bearish_retest", level: z.price, direction: "sell", detail: `Price broke below ${roundPrice(z.price)} and is retesting it as resistance.` };
      }
      if (last.close > z.zoneHigh) {
        return { status: "false_breakout_low", level: z.price, direction: "buy", detail: `Breakdown below ${roundPrice(z.price)} failed; closed back above (potential bear trap).` };
      }
      return { status: "bearish_breakdown", level: z.price, direction: "sell", detail: `Confirmed close breakdown below ${roundPrice(z.price)}.` };
    }
  }
  return { status: "none", detail: null };
}

function classifyMarketCondition(trendState, adx14, atrRatio, dealingRange, pivots) {
  const recentBarsRange = dealingRange ? dealingRange.high - dealingRange.low : 0;
  const lastH = pivots.highs.slice(-2);
  const lastL = pivots.lows.slice(-2);
  const mixedSwings = lastH.length === 2 && lastL.length === 2 && (
    (lastH[1].price > lastH[0].price && lastL[1].price < lastL[0].price) ||
    (lastH[1].price < lastH[0].price && lastL[1].price > lastL[0].price)
  );
  if (atrRatio !== null && atrRatio <= 0.72) {
    return { condition: "consolidating", label: "Consolidating (Volatility Compression)", momentumType: "corrective" };
  }
  if (mixedSwings || (adx14 !== null && adx14 < 18)) {
    return { condition: "range_bound", label: "Range-Bound / Choppy", momentumType: "corrective" };
  }
  if (trendState === "bullish" && recentBarsRange > 0) {
    return { condition: "trending_bullish", label: adx14 >= 25 ? "Strong Bullish Trend" : "Bullish Market Structure", momentumType: adx14 >= 22 ? "impulsive" : "corrective" };
  }
  if (trendState === "bearish" && recentBarsRange > 0) {
    return { condition: "trending_bearish", label: adx14 >= 25 ? "Strong Bearish Trend" : "Bearish Market Structure", momentumType: adx14 >= 22 ? "impulsive" : "corrective" };
  }
  return { condition: "transitional", label: "Transitional / Unclear Direction", momentumType: "mixed" };
}

// ---------------------------------------------------------------------------
// Risk-to-Reward Helper
// ---------------------------------------------------------------------------

export function computeRiskReward(direction, entry, stopLoss, target) {
  const e = Number(entry), sl = Number(stopLoss), tp = Number(target);
  if (![e, sl, tp].every(Number.isFinite)) return null;
  const risk = direction === "buy" ? e - sl : sl - e;
  const reward = direction === "buy" ? tp - e : e - tp;
  if (risk <= 0 || reward <= 0) return null;
  return roundPrice(reward / risk, 2);
}

// ---------------------------------------------------------------------------
// Full Single-Timeframe Deterministic Analysis
// ---------------------------------------------------------------------------

/**
 * Conservative fallback for clean directional impulses with no confirmed
 * two-sided swing sequence. A wick sweep alone never creates directional bias.
 */
export function inferDirectionalImpulse(bars, indicators, config = STRATEGY_CONFIG.trendFallback) {
  const lookback = Math.min(config.lookbackBars, bars.length - 1);
  if (lookback < 10) return { direction: "none", efficiency: null, netMoveAtr: null, reason: "insufficient_history" };
  const window = bars.slice(-(lookback + 1));
  const netMove = window.at(-1).close - window[0].close;
  const pathLength = window.slice(1).reduce((sum, bar, i) => sum + Math.abs(bar.close - window[i].close), 0);
  const efficiency = pathLength > 0 ? Math.abs(netMove) / pathLength : 0;
  const atr = indicators?.volatility?.atr14;
  const netMoveAtr = Number.isFinite(atr) && atr > 0 ? Math.abs(netMove) / atr : null;
  const ema = indicators?.ema;
  const emaAligned = netMove > 0
    ? ema?.trend === "bullish" || (ema?.ema20 != null && window.at(-1).close > ema.ema20 && ema.ema20_slope === "rising")
    : netMove < 0
      ? ema?.trend === "bearish" || (ema?.ema20 != null && window.at(-1).close < ema.ema20 && ema.ema20_slope === "falling")
      : false;
  const accepted = efficiency >= config.minimumDirectionalEfficiency
    && netMoveAtr != null && netMoveAtr >= config.minimumNetMoveAtr && emaAligned;
  return {
    direction: accepted ? (netMove > 0 ? "bullish" : "bearish") : "none",
    efficiency: roundPrice(efficiency, 3),
    netMoveAtr: roundPrice(netMoveAtr, 2),
    reason: accepted ? "directional_efficiency_and_atr_confirmed" : "impulse_thresholds_not_met",
  };
}

export function analyzeTimeframe(rawBars, timeframe = "15m", options = {}) {
  const bars = normalizeBars(rawBars);
  const step = TIMEFRAME_SECONDS[timeframe] ?? 60;
  const last = bars.at(-1) ?? null;

  if (bars.length < 15 || !last) {
    return {
      timeframe,
      status: "insufficient_data",
      barCount: bars.length,
      direction: "none",
      priorTrend: "unknown",
      lastClose: last?.close ?? null,
      lastTime: last?.time ?? null,
      drawings: [],
      warnings: [`Only ${bars.length} valid candle(s) on ${timeframe}; at least 15 closed candles are required for structure detection.`],
    };
  }

  const indicators = computeIndicators(bars);
  const atrValue = indicators.volatility?.atr14 ?? null;
  const pivotSpan = STRATEGY_CONFIG.structure.pivotConfirmationBars[timeframe] ?? 2;
  const pivots = detectSwingPivots(bars, pivotSpan, pivotSpan);
  const structureInfo = detectStructureEvents(bars, pivots, atrValue);
  const liquidityPools = detectLiquidityPools(bars, pivots, pivots.eqTolerance);
  const fvgs = detectFVGs(bars, atrValue, 5);
  const orderBlocks = detectOrderBlocks(bars, structureInfo.events, 4);
  const dealingRange = detectDealingRange(bars, Math.min(40, bars.length));
  const patterns = detectCandlestickPatterns(bars, atrValue);
  const srZones = detectSupportResistance(bars, pivots, atrValue);
  const trendlines = detectTrendlines(pivots);
  const breakoutRetest = detectBreakoutRetest(bars, srZones);
  const impulse = inferDirectionalImpulse(bars, indicators);
  const resolvedTrendState = structureInfo.trendState !== "unknown" ? structureInfo.trendState : impulse.direction;
  const marketCondition = classifyMarketCondition(
    resolvedTrendState,
    indicators.volatility?.adx14 ?? null,
    indicators.volatility?.atr_ratio ?? null,
    dealingRange,
    pivots
  );

  // Recent event flags (within last 6 candles for recency)
  const recencyCut = Math.max(0, bars.length - 6);
  const recentEvents = structureInfo.events.filter((e) => e.index >= recencyCut);
  const recentSweeps = structureInfo.sweeps.filter((s) => s.index >= recencyCut);
  const latestEvent = structureInfo.events.at(-1) ?? null;
  const latestSweep = recentSweeps.at(-1) ?? null;

  const bullishBos = recentEvents.some((e) => e.type === "BOS" && e.direction === "buy");
  const bearishBos = recentEvents.some((e) => e.type === "BOS" && e.direction === "sell");
  const bullishMss = recentEvents.some((e) => e.type === "CHoCH" && e.direction === "buy");
  const bearishMss = recentEvents.some((e) => e.type === "CHoCH" && e.direction === "sell");
  const sweepLow = recentSweeps.some((s) => s.direction === "buy");
  const sweepHigh = recentSweeps.some((s) => s.direction === "sell");

  // Wick sweeps are contextual evidence, not standalone directional triggers.
  let direction = "none";
  if (bullishMss || bullishBos) direction = "buy";
  else if (bearishMss || bearishBos) direction = "sell";
  else if (!["range_bound", "consolidating"].includes(marketCondition.condition) && resolvedTrendState === "bullish") direction = "buy";
  else if (!["range_bound", "consolidating"].includes(marketCondition.condition) && resolvedTrendState === "bearish") direction = "sell";

  const inducement = detectInducement(bars, pivots, direction);

  // Impulsive vs corrective leg check on last 5 bars
  const last5 = bars.slice(-5);
  const avgBody = bars.slice(-25).reduce((s, b) => s + Math.abs(b.close - b.open), 0) / Math.min(25, bars.length);
  const last5Body = last5.reduce((s, b) => s + Math.abs(b.close - b.open), 0) / last5.length;
  const moveType = avgBody > 0 && last5Body >= avgBody * 1.35 ? "impulsive" : "corrective";

  // Freshness check
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const ageMs = Math.max(0, (nowSec - (last.time + step)) * 1000);
  const maxAgeMs = TIMEFRAME_MAX_AGE_MS[timeframe] ?? 180_000;
  const isStale = options.skipFreshness ? false : ageMs > maxAgeMs;

  // Build coordinate-locked AI drawings (time in unix seconds, price numeric)
  const endTime = last.time + step * 16;
  const drawings = [];

  // 1. Structure Swing Labels (last 6 confirmed swings)
  for (const sw of pivots.sequence.slice(-6)) {
    drawings.push({
      id: `${timeframe}-sw-${sw.time}-${sw.kind}`,
      layer: "structure",
      type: "event",
      timeframe,
      event: sw.label,
      time: sw.time,
      price: sw.price,
      direction: sw.kind === "low" ? "buy" : "sell",
      label: sw.label,
      status: "confirmed",
      evidence: `Confirmed swing ${sw.kind} labeled ${sw.label} at ${formatPrice(sw.price)}.`,
    });
  }

  // 2. Confirmed BOS / CHoCH & Sweep events (last 4)
  for (const ev of structureInfo.events.slice(-4)) {
    drawings.push({
      id: `${timeframe}-${ev.type}-${ev.time}-${ev.direction}`,
      layer: "structure",
      type: "bos_line",
      timeframe,
      event: ev.type,
      startTime: ev.swingTime,
      endTime: ev.time,
      time: ev.time,
      price: ev.price,
      direction: ev.direction,
      label: `${ev.type} (${ev.direction === "buy" ? "Bull" : "Bear"})`,
      status: "confirmed",
      evidence: ev.evidence,
    });
  }
  for (const sw of structureInfo.sweeps.slice(-3)) {
    drawings.push({
      id: `${timeframe}-${sw.type}-${sw.time}`,
      layer: "liquidity",
      type: "event",
      timeframe,
      event: "SWEEP",
      time: sw.time,
      price: sw.wickExtreme,
      direction: sw.direction,
      label: sw.type === "BSL_SWEEP" ? "BSL Sweep" : "SSL Sweep",
      status: "confirmed",
      evidence: sw.evidence,
    });
  }

  // 3. Liquidity Pools (BSL / SSL / EQH / EQL)
  for (const pool of liquidityPools.slice(0, 4)) {
    drawings.push({
      id: `${timeframe}-liq-${pool.kind}-${pool.startTime}`,
      layer: "liquidity",
      type: "liquidity",
      timeframe,
      price: pool.price,
      startTime: pool.startTime,
      endTime,
      direction: pool.direction,
      label: pool.kind === "EQH" || pool.kind === "EQL" ? `${pool.kind} (${pool.touches}x)` : pool.kind,
      status: pool.status,
      evidence: pool.evidence,
    });
  }

  if (inducement) {
    drawings.push({
      id: `${timeframe}-inducement-${inducement.time}`,
      layer: "liquidity",
      type: "inducement",
      timeframe,
      price: inducement.price,
      startTime: inducement.time,
      endTime,
      direction: inducement.direction,
      label: "IDM",
      status: "heuristic",
      evidence: inducement.evidence,
    });
  }

  // 4. Dealing Range / Premium / Discount / EQ
  if (dealingRange) {
    drawings.push(
      { id: `${timeframe}-range-high`, layer: "zones", type: "range", timeframe, price: dealingRange.high, startTime: dealingRange.startTime, endTime, direction: "sell", label: "Range High", status: "active", evidence: "Highest high of the active dealing range." },
      { id: `${timeframe}-equilibrium`, layer: "zones", type: "range", timeframe, price: dealingRange.equilibrium, startTime: dealingRange.startTime, endTime, direction: "neutral", label: "Equilibrium 50%", status: "active", evidence: `50% midpoint of dealing range. Price is currently in ${dealingRange.zone} (${dealingRange.positionPct}%).` },
      { id: `${timeframe}-range-low`, layer: "zones", type: "range", timeframe, price: dealingRange.low, startTime: dealingRange.startTime, endTime, direction: "buy", label: "Range Low", status: "active", evidence: "Lowest low of the active dealing range." },
      { id: `${timeframe}-premium`, layer: "zones", type: "premium_zone", timeframe, priceLow: dealingRange.equilibrium, priceHigh: dealingRange.high, startTime: dealingRange.startTime, endTime, direction: "sell", label: "Premium Zone", status: "active", evidence: "Upper half (>50%) of dealing range — favors selling confluence." },
      { id: `${timeframe}-discount`, layer: "zones", type: "discount_zone", timeframe, priceLow: dealingRange.low, priceHigh: dealingRange.equilibrium, startTime: dealingRange.startTime, endTime, direction: "buy", label: "Discount Zone", status: "active", evidence: "Lower half (<50%) of dealing range — favors buying confluence." }
    );
  }

  // 5. FVGs & Order Blocks
  for (const z of fvgs.active.slice(-3)) {
    drawings.push({
      id: `${timeframe}-fvg-${z.startTime}`,
      layer: "fvg",
      type: "fvg",
      timeframe,
      priceLow: z.low,
      priceHigh: z.high,
      ce: z.ce,
      startTime: z.startTime,
      endTime,
      direction: z.direction,
      label: z.direction === "buy" ? "Bull FVG" : "Bear FVG",
      status: z.status,
      evidence: z.evidence,
    });
  }
  for (const ob of orderBlocks.active.slice(0, 3)) {
    drawings.push({
      id: `${timeframe}-ob-${ob.startTime}`,
      layer: "order_block",
      type: "order_block",
      timeframe,
      priceLow: ob.low,
      priceHigh: ob.high,
      startTime: ob.startTime,
      endTime,
      direction: ob.direction,
      label: ob.direction === "buy" ? "Bull OB" : "Bear OB",
      status: ob.status,
      evidence: ob.evidence,
    });
  }

  // 6. S/R Zones & Auto Trendlines
  for (const sr of srZones.slice(0, 3)) {
    drawings.push({
      id: `${timeframe}-sr-${sr.startTime}-${sr.role}`,
      layer: "sr",
      type: "sr_zone",
      timeframe,
      price: sr.price,
      priceLow: sr.zoneLow,
      priceHigh: sr.zoneHigh,
      startTime: sr.startTime,
      endTime,
      direction: sr.role === "support" ? "buy" : "sell",
      label: `${sr.role === "support" ? "S" : "R"} (${sr.touches}x)`,
      status: sr.strength,
      evidence: sr.evidence,
    });
  }
  for (const tl of trendlines) {
    drawings.push({
      id: `${timeframe}-${tl.id}`,
      layer: "sr",
      type: "trendline",
      timeframe,
      points: [tl.p1, tl.p2],
      direction: tl.direction,
      label: tl.label,
      status: "active",
      evidence: tl.evidence,
    });
  }

  // Strip private _series before returning plain JSON-safe object
  const { _series, ...cleanIndicators } = indicators;
  const knowledge = buildKnowledgeContext({
    bars, timeframe, pivots, indicators,
    supportResistance: srZones, fvgs: fvgs.active,
    orderBlocks: orderBlocks.active, sweeps: structureInfo.sweeps,
  });

  return {
    timeframe,
    role: TIMEFRAME_ROLES[timeframe]?.role ?? "supplementary",
    status: "ok",
    barCount: bars.length,
    isStale,
    ageSeconds: Math.round(ageMs / 1000),
    direction,
    priorTrend: resolvedTrendState,
    trendFallback: impulse,
    strategyConfigVersion: STRATEGY_CONFIG.version,
    strategyConfigValidationStatus: STRATEGY_CONFIG.validationStatus,
    marketCondition,
    moveType,
    lastClose: roundPrice(last.close, 6),
    lastTime: last.time,
    lastObservedAt: (last.time + step) * 1000,
    rangeHigh: dealingRange?.high ?? null,
    rangeLow: dealingRange?.low ?? null,
    midpoint: dealingRange?.equilibrium ?? null,
    premiumDiscount: dealingRange?.zone ?? "unknown",
    dealingRange,
    bullishBos,
    bearishBos,
    bullishMss,
    bearishMss,
    sweepLow,
    sweepHigh,
    latestEvent,
    latestSweep,
    wickPenetrations: structureInfo.wickPenetrations.slice(-3),
    swings: pivots.sequence.slice(-10),
    liquidityPools,
    inducement,
    fvg: fvgs.active.at(-1) ?? null,
    fvgs: fvgs.active,
    orderBlock: orderBlocks.active[0] ?? null,
    orderBlocks: orderBlocks.active,
    supportResistance: srZones,
    trendlines,
    candlestickPatterns: patterns,
    knowledge,
    breakoutRetest,
    indicators: cleanIndicators,
    drawings,
    warnings: isStale ? [`${timeframe.toUpperCase()} candle is stale (${Math.round(ageMs / 60000)}m old).`] : [],
  };
}

// ---------------------------------------------------------------------------
// Multi-Timeframe Hierarchical Reasoning & Setup Builder
// ---------------------------------------------------------------------------

export function analyzeMultiTimeframe(symbol, framesInput = {}, options = {}) {
  const analyzedFrames = {};
  const missingFrames = [];
  const staleFrames = [];

  for (const tf of TIMEFRAME_ORDER) {
    const raw = framesInput[tf];
    if (!Array.isArray(raw) || !raw.length) {
      missingFrames.push(tf);
      continue;
    }
    const res = analyzeTimeframe(raw, tf, options);
    analyzedFrames[tf] = res;
    if (res.status !== "ok") missingFrames.push(tf);
    else if (res.isStale) staleFrames.push(tf);
  }

  const pickTf = options.activeTimeframe && analyzedFrames[options.activeTimeframe]?.status === "ok"
    ? analyzedFrames[options.activeTimeframe]
    : analyzedFrames["15m"]?.status === "ok" ? analyzedFrames["15m"]
    : analyzedFrames["1h"]?.status === "ok" ? analyzedFrames["1h"]
    : Object.values(analyzedFrames).find((f) => f.status === "ok");

  if (!pickTf) {
    return {
      symbol,
      status: "insufficient_data",
      decision: "INSUFFICIENT_DATA",
      evidence_tier: "insufficient_data",
      confidence: "insufficient",
      grade: "INVALID",
      score: 0,
      direction: "none",
      market_bias: "unknown",
      data_quality: "unavailable",
      missing_timeframes: missingFrames,
      stale_timeframes: staleFrames,
      timeframes: analyzedFrames,
      narrative: `INSUFFICIENT DATA · ${symbol}\n\nNo valid candle history was available across any timeframe. Load chart data before running analysis.`,
      generated_at: new Date().toISOString(),
    };
  }

  const d1 = analyzedFrames["1d"];
  const h4 = analyzedFrames["4h"];
  const h1 = analyzedFrames["1h"];
  const m30 = analyzedFrames["30m"];
  const m15 = analyzedFrames["15m"];
  const m5 = analyzedFrames["5m"];
  const m1 = analyzedFrames["1m"];

  // Logical hierarchy (NOT 7 independent votes):
  //   1. Macro/HTF Context (1D/4H)
  //   2. Primary Directional Bias (1H, falling back to active TF if missing)
  //   3. Setup Context (15M)
  //   4. Entry Confirmation (5M / 1M)
  const primaryBiasFrame = h1?.status === "ok" ? h1 : h4?.status === "ok" ? h4 : pickTf;
  const bias = primaryBiasFrame.direction;
  const macroFrame = d1?.status === "ok" ? d1 : h4?.status === "ok" ? h4 : null;
  const htfConflict = Boolean(
    bias !== "none" &&
    ((d1?.status === "ok" && d1.direction !== "none" && d1.direction !== bias) ||
     (h4?.status === "ok" && h4.direction !== "none" && h4.direction !== bias))
  );
  const ltfConflict = Boolean(
    bias !== "none" &&
    m5?.status === "ok" && m5.direction !== "none" && m5.direction !== bias
  );

  // Confluence scoring out of 100 (evidence quality, NOT win probability)
  let score = 0;
  const confluences = [];
  const conflicts = [];

  if (bias !== "none") {
    score += 18;
    confluences.push(`Primary ${primaryBiasFrame.timeframe.toUpperCase()} structure is ${bias === "buy" ? "bullish" : "bearish"} (${primaryBiasFrame.marketCondition.label}).`);
  } else {
    conflicts.push(`Primary ${primaryBiasFrame.timeframe.toUpperCase()} directional structure is unclear / transitional.`);
  }

  if (macroFrame?.status === "ok" && macroFrame.direction === bias && bias !== "none") {
    score += 16;
    confluences.push(`HTF ${macroFrame.timeframe.toUpperCase()} aligns with ${bias === "buy" ? "bullish" : "bearish"} direction.`);
  } else if (htfConflict) {
    conflicts.push(`Higher-timeframe conflict: ${d1?.direction && d1.direction !== bias ? "1D is " + d1.direction : "4H is " + h4?.direction} vs ${primaryBiasFrame.timeframe.toUpperCase()} ${bias}.`);
  }

  const setupFrame = m15?.status === "ok" ? m15 : pickTf;
  const execFrame = m5?.status === "ok" ? m5 : pickTf;

  if (setupFrame.direction === bias && bias !== "none") {
    score += 14;
    confluences.push(`Setup TF (${setupFrame.timeframe.toUpperCase()}) aligns with ${bias === "buy" ? "bullish" : "bearish"} bias.`);
  } else if (setupFrame.direction !== "none" && bias !== "none") {
    conflicts.push(`Setup TF (${setupFrame.timeframe.toUpperCase()}) opposes ${primaryBiasFrame.timeframe.toUpperCase()} bias.`);
  }

  if (execFrame.direction === bias && bias !== "none") {
    score += 12;
    confluences.push(`Execution TF (${execFrame.timeframe.toUpperCase()}) confirms ${bias === "buy" ? "bullish" : "bearish"} direction.`);
  }

  const hasSweep = bias === "buy" ? (setupFrame.sweepLow || execFrame.sweepLow) : bias === "sell" ? (setupFrame.sweepHigh || execFrame.sweepHigh) : false;
  if (hasSweep) {
    score += 10;
    confluences.push(`Recent ${bias === "buy" ? "SSL" : "BSL"} liquidity sweep confirmed.`);
  }

  const hasBreak = bias === "buy" ? (execFrame.bullishMss || execFrame.bullishBos || setupFrame.bullishMss) : bias === "sell" ? (execFrame.bearishMss || execFrame.bearishBos || setupFrame.bearishMss) : false;
  if (hasBreak) {
    score += 12;
    confluences.push(`Confirmed candle-close ${execFrame.bullishMss || execFrame.bearishMss ? "CHoCH/MSS" : "BOS"} on ${execFrame.timeframe.toUpperCase()}.`);
  }

  const pdAligned = bias === "buy" ? setupFrame.premiumDiscount === "discount" : bias === "sell" ? setupFrame.premiumDiscount === "premium" : false;
  if (pdAligned) {
    score += 8;
    confluences.push(`Price is in ${setupFrame.premiumDiscount} (${setupFrame.dealingRange?.positionPct}%) — favorable location for ${bias}.`);
  } else if (bias !== "none" && setupFrame.premiumDiscount !== "unknown") {
    conflicts.push(`Price is in ${setupFrame.premiumDiscount} (${setupFrame.dealingRange?.positionPct}%), opposing optimal ${bias} value location.`);
  }

  const activeFvg = (bias === "buy" ? setupFrame.fvgs.find((z) => z.direction === "buy") : setupFrame.fvgs.find((z) => z.direction === "sell"))
    || (bias === "buy" ? execFrame.fvgs.find((z) => z.direction === "buy") : execFrame.fvgs.find((z) => z.direction === "sell"));
  const activeOb = (bias === "buy" ? setupFrame.orderBlocks.find((z) => z.direction === "buy") : setupFrame.orderBlocks.find((z) => z.direction === "sell"))
    || (bias === "buy" ? execFrame.orderBlocks.find((z) => z.direction === "buy") : execFrame.orderBlocks.find((z) => z.direction === "sell"));

  if (activeFvg) {
    score += 5;
    confluences.push(`Active ${bias === "buy" ? "bullish" : "bearish"} FVG present (${formatPrice(activeFvg.low)}–${formatPrice(activeFvg.high)}).`);
  }
  if (activeOb) {
    score += 5;
    confluences.push(`Active ${bias === "buy" ? "bullish" : "bearish"} Order Block (${formatPrice(activeOb.low)}–${formatPrice(activeOb.high)}).`);
  }

  if (missingFrames.length > 3) score = Math.max(0, score - 15);
  if (staleFrames.length > 0 && !options.skipFreshness) score = Math.max(0, score - 10);
  if (htfConflict) score = Math.max(0, score - 12);
  score = Math.max(0, Math.min(100, Math.round(score)));

  // Data quality state
  const availableCount = TIMEFRAME_ORDER.length - missingFrames.length;
  const dataQuality = staleFrames.length > 0 && !options.skipFreshness
    ? "stale"
    : availableCount >= 5 ? "verified" : "partial";

  // Scenarios (always objective, anchored in actual S/R & liquidity)
  const priceNow = pickTf.lastClose;
  const nearestBsl = pickTf.liquidityPools.find((p) => p.side === "BSL" && p.status === "active" && p.price > priceNow);
  const nearestSsl = pickTf.liquidityPools.find((p) => p.side === "SSL" && p.status === "active" && p.price < priceNow);
  const bullTarget = nearestBsl?.price ?? pickTf.rangeHigh;
  const bearTarget = nearestSsl?.price ?? pickTf.rangeLow;
  const bullTrigger = pickTf.rangeHigh && priceNow < pickTf.rangeHigh ? (pickTf.orderBlocks.find((o) => o.direction === "buy")?.high ?? pickTf.midpoint ?? priceNow) : priceNow;
  const bearTrigger = pickTf.rangeLow && priceNow > pickTf.rangeLow ? (pickTf.orderBlocks.find((o) => o.direction === "sell")?.low ?? pickTf.midpoint ?? priceNow) : priceNow;

  const bullishScenario = {
    condition: `Price holds above ${formatPrice(pickTf.orderBlocks.find((o) => o.direction === "buy")?.low ?? pickTf.rangeLow)} and closes above ${formatPrice(bullTrigger)}.`,
    target: bullTarget,
    invalidation: pickTf.orderBlocks.find((o) => o.direction === "buy")?.low ?? pickTf.rangeLow,
  };
  const bearishScenario = {
    condition: `Price rejects below ${formatPrice(pickTf.orderBlocks.find((o) => o.direction === "sell")?.high ?? pickTf.rangeHigh)} and closes below ${formatPrice(bearTrigger)}.`,
    target: bearTarget,
    invalidation: pickTf.orderBlocks.find((o) => o.direction === "sell")?.high ?? pickTf.rangeHigh,
  };

  // Build Setup Candidate ONLY when evidence supports a real level-based setup (never forced)
  const atr = pickTf.indicators?.volatility?.atr14 ?? Math.abs((pickTf.rangeHigh - pickTf.rangeLow) * 0.08);
  let setupCandidate = null;
  if (bias !== "none" && score >= 52 && (activeOb || activeFvg || hasSweep || hasBreak)) {
    const entryLow = activeOb?.low ?? activeFvg?.low ?? (bias === "buy" ? priceNow - atr * 0.35 : priceNow);
    const entryHigh = activeOb?.high ?? activeFvg?.high ?? (bias === "buy" ? priceNow : priceNow + atr * 0.35);
    const entryMid = (entryLow + entryHigh) / 2;
    const stopLoss = bias === "buy"
      ? roundPrice(Math.min(entryLow, pickTf.rangeLow ?? entryLow) - atr * 0.35, 6)
      : roundPrice(Math.max(entryHigh, pickTf.rangeHigh ?? entryHigh) + atr * 0.35, 6);
    const riskDist = Math.abs(entryMid - stopLoss);
    const tp1 = bias === "buy"
      ? roundPrice(Math.max(entryMid + riskDist * 1.8, bullTarget ?? entryMid + riskDist * 2), 6)
      : roundPrice(Math.min(entryMid - riskDist * 1.8, bearTarget ?? entryMid - riskDist * 2), 6);
    const tp2 = bias === "buy"
      ? roundPrice(entryMid + riskDist * 3.0, 6)
      : roundPrice(entryMid - riskDist * 3.0, 6);
    const rr1 = computeRiskReward(bias, entryMid, stopLoss, tp1);
    const rr2 = computeRiskReward(bias, entryMid, stopLoss, tp2);

    if (rr1 && rr1 >= 1.5 && riskDist > 0) {
      const confirmed = !htfConflict && !ltfConflict && hasBreak && (hasSweep || pdAligned) && dataQuality === "verified";
      setupCandidate = {
        direction: bias === "buy" ? "long" : "short",
        timeframe: pickTf.timeframe,
        status: confirmed ? "awaiting_confirmation" : "potential",
        entryZone: { low: roundPrice(entryLow, 6), high: roundPrice(entryHigh, 6), mid: roundPrice(entryMid, 6) },
        stopLoss,
        stopLossReason: bias === "buy"
          ? `Below ${activeOb ? "bullish OB" : "range low"} with 0.35× ATR buffer (${formatPrice(atr * 0.35)}).`
          : `Above ${activeOb ? "bearish OB" : "range high"} with 0.35× ATR buffer (${formatPrice(atr * 0.35)}).`,
        targets: [
          { label: "TP1", price: tp1, rr: rr1, reason: `Primary opposing ${bias === "buy" ? "BSL/high" : "SSL/low"} liquidity objective.` },
          { label: "TP2", price: tp2, rr: rr2, reason: "Extended 1:3 R:R expansion objective." },
        ],
        riskReward: rr1,
        confirmationConditions: [
          `${execFrame.timeframe.toUpperCase()} candle-close ${bias === "buy" ? "bullish" : "bearish"} confirmation inside entry zone.`,
          ...(hasSweep ? [] : [`Sweep of resting ${bias === "buy" ? "SSL" : "BSL"} liquidity before entry.`]),
          ...(dataQuality !== "verified" ? ["Fresh, non-stale multi-timeframe candle feed verified."] : []),
        ],
        invalidationConditions: [
          `Candle close ${bias === "buy" ? "below" : "above"} ${formatPrice(stopLoss)}.`,
          `${primaryBiasFrame.timeframe.toUpperCase()} ${bias === "buy" ? "bearish" : "bullish"} CHoCH invalidating directional bias.`,
        ],
      };
    }
  }

  // Evidence tier & honest confidence
  const confirmedReady = Boolean(setupCandidate && !htfConflict && hasBreak && score >= 70 && dataQuality === "verified");
  const evidenceTier = confirmedReady ? "confirmed_setup"
    : setupCandidate ? "possible_scenario"
    : "observed_condition";

  const grade = score >= 75 ? "A" : score >= 58 ? "B" : score >= 40 ? "C" : "INVALID";
  const decision = confirmedReady ? "WATCH" : dataQuality === "stale" ? "NO_TRADE" : "NO_TRADE";
  const confidence = dataQuality === "stale" || availableCount < 2 ? "low"
    : score >= 74 && !htfConflict ? "high"
    : score >= 55 ? "moderate"
    : "low";

  // Scenario Projection Overlay Drawings (subtle visual arrows on active TF)
  const scenarioDrawings = [];
  const step = TIMEFRAME_SECONDS[pickTf.timeframe] ?? 60;
  if (bullTarget && Number.isFinite(bullTarget) && bullTarget > priceNow) {
    scenarioDrawings.push({
      id: `${pickTf.timeframe}-scenario-bull`,
      layer: "scenarios",
      type: "scenario_arrow",
      timeframe: pickTf.timeframe,
      direction: "buy",
      points: [{ time: pickTf.lastTime, price: priceNow }, { time: pickTf.lastTime + step * 10, price: bullTarget }],
      label: "Bull Scenario",
      status: "projection",
      evidence: bullishScenario.condition,
    });
  }
  if (bearTarget && Number.isFinite(bearTarget) && bearTarget < priceNow) {
    scenarioDrawings.push({
      id: `${pickTf.timeframe}-scenario-bear`,
      layer: "scenarios",
      type: "scenario_arrow",
      timeframe: pickTf.timeframe,
      direction: "sell",
      points: [{ time: pickTf.lastTime, price: priceNow }, { time: pickTf.lastTime + step * 10, price: bearTarget }],
      label: "Bear Scenario",
      status: "projection",
      evidence: bearishScenario.condition,
    });
  }
  if (setupCandidate) {
    scenarioDrawings.push({
      id: `${pickTf.timeframe}-trade-plan`,
      layer: "setup",
      type: "rr_box",
      timeframe: pickTf.timeframe,
      direction: setupCandidate.direction === "long" ? "buy" : "sell",
      startTime: pickTf.lastTime,
      endTime: pickTf.lastTime + step * 14,
      entry: setupCandidate.entryZone.mid,
      entryLow: setupCandidate.entryZone.low,
      entryHigh: setupCandidate.entryZone.high,
      stopLoss: setupCandidate.stopLoss,
      takeProfit: setupCandidate.targets[0].price,
      tp2: setupCandidate.targets[1]?.price ?? null,
      rr: setupCandidate.riskReward,
      label: `${setupCandidate.direction.toUpperCase()} 1:${setupCandidate.riskReward}`,
      status: setupCandidate.status,
      evidence: `Entry ${formatPrice(setupCandidate.entryZone.low)}–${formatPrice(setupCandidate.entryZone.high)}, SL ${formatPrice(setupCandidate.stopLoss)}, TP1 ${formatPrice(setupCandidate.targets[0].price)}.`,
    });
  }

  const whatWouldChange = [
    bias === "buy"
      ? `Bearish candle close below ${formatPrice(pickTf.rangeLow)} or ${primaryBiasFrame.timeframe.toUpperCase()} bearish CHoCH shifts context bearish.`
      : bias === "sell"
      ? `Bullish candle close above ${formatPrice(pickTf.rangeHigh)} or ${primaryBiasFrame.timeframe.toUpperCase()} bullish CHoCH shifts context bullish.`
      : `A confirmed close beyond ${formatPrice(pickTf.rangeHigh)} or ${formatPrice(pickTf.rangeLow)} with displacement would establish direction.`,
    ...(htfConflict ? ["Resolution of higher-timeframe conflict (1D/4H aligning with 1H)."] : []),
    ...(staleFrames.length ? [`Refreshing stale timeframe(s): ${staleFrames.join(", ")}.`] : []),
    ...(missingFrames.length ? [`Loading missing timeframe(s): ${missingFrames.join(", ")}.`] : []),
  ];

  // Assemble clean, structured human-readable analysis report
  const narrativeLines = [
    `${decision === "WATCH" ? "POTENTIAL SETUP (WATCH)" : "NO CONFIRMED ENTRY"} · ${symbol} (${pickTf.timeframe.toUpperCase()})`,
    `Market condition: ${pickTf.marketCondition.label} · Move character: ${pickTf.moveType}`,
    `Directional context: ${bias === "buy" ? "Bullish" : bias === "sell" ? "Bearish" : "Neutral / Mixed"} (from ${primaryBiasFrame.timeframe.toUpperCase()})`,
    `Evidence tier: ${evidenceTier.replace(/_/g, " ").toUpperCase()} · Confidence: ${confidence.toUpperCase()} (${score}/100, Grade ${grade})`,
    `Data quality: ${dataQuality.toUpperCase()}${missingFrames.length ? ` · Missing: ${missingFrames.join(", ")}` : ""}${staleFrames.length ? ` · Stale: ${staleFrames.join(", ")}` : ""}`,
    "",
    "MULTI-TIMEFRAME HIERARCHY",
  ];
  for (const tf of TIMEFRAME_ORDER) {
    const f = analyzedFrames[tf];
    const roleLabel = TIMEFRAME_ROLES[tf]?.label ?? tf;
    if (!f || f.status !== "ok") {
      narrativeLines.push(`- ${tf.toUpperCase()} (${roleLabel}): unavailable / insufficient candles.`);
      continue;
    }
    const tags = [];
    if (f.bullishMss) tags.push("Bull CHoCH");
    else if (f.bearishMss) tags.push("Bear CHoCH");
    else if (f.bullishBos) tags.push("Bull BOS");
    else if (f.bearishBos) tags.push("Bear BOS");
    if (f.sweepLow) tags.push("SSL sweep");
    if (f.sweepHigh) tags.push("BSL sweep");
    narrativeLines.push(`- ${tf.toUpperCase()} (${roleLabel}): ${f.direction === "buy" ? "Bullish" : f.direction === "sell" ? "Bearish" : "Mixed"} · ${f.premiumDiscount} · Close ${formatPrice(f.lastClose)}${tags.length ? " · " + tags.join(", ") : ""}${f.isStale ? " [STALE]" : ""}.`);
  }

  narrativeLines.push("", "KEY CONFLUENCE & EVIDENCE");
  for (const c of confluences) narrativeLines.push(`- ${c}`);
  if (conflicts.length) {
    narrativeLines.push("", "CONFLICTS / UNCERTAINTY");
    for (const c of conflicts) narrativeLines.push(`- ${c}`);
  }
  if (pickTf.candlestickPatterns.length) {
    narrativeLines.push("", "PRICE ACTION SIGNALS");
    for (const p of pickTf.candlestickPatterns) narrativeLines.push(`- ${p.name}: ${p.evidence}`);
  }
  if (pickTf.wickPenetrations.length) {
    const w = pickTf.wickPenetrations.at(-1);
    narrativeLines.push(`- Wick vs Break Check: ${w.evidence}`);
  }

  narrativeLines.push("", "BULLISH SCENARIO", `- ${bullishScenario.condition} Objective: ${formatPrice(bullishScenario.target)}. Invalidation: ${formatPrice(bullishScenario.invalidation)}.`);
  narrativeLines.push("", "BEARISH SCENARIO", `- ${bearishScenario.condition} Objective: ${formatPrice(bearishScenario.target)}. Invalidation: ${formatPrice(bearishScenario.invalidation)}.`);

  if (setupCandidate) {
    narrativeLines.push(
      "",
      `LEVEL-BASED ${setupCandidate.direction.toUpperCase()} SCENARIO (${setupCandidate.status.replace(/_/g, " ").toUpperCase()})`,
      `- Entry zone: ${formatPrice(setupCandidate.entryZone.low)}–${formatPrice(setupCandidate.entryZone.high)}`,
      `- Stop Loss: ${formatPrice(setupCandidate.stopLoss)} — ${setupCandidate.stopLossReason}`,
      `- Take Profit 1: ${formatPrice(setupCandidate.targets[0].price)} (R:R 1:${setupCandidate.targets[0].rr})`,
      `- Take Profit 2: ${formatPrice(setupCandidate.targets[1].price)} (R:R 1:${setupCandidate.targets[1].rr})`,
      `- Confirmation required: ${setupCandidate.confirmationConditions.join(" ")}`,
      `- Invalidation: ${setupCandidate.invalidationConditions.join(" ")}`
    );
  } else {
    narrativeLines.push("", "SETUP STATUS", "- No justified entry setup at current evidence quality. Waiting for sweep + confirmed structure break.");
  }

  narrativeLines.push("", "WHAT WOULD CHANGE THIS ANALYSIS");
  for (const w of whatWouldChange) narrativeLines.push(`- ${w}`);

  const opportunityAssessment = buildOpportunityAssessment(analyzedFrames, pickTf.timeframe);
  const decisionAssessment = evaluateDecision({ opportunityAssessment, frames: analyzedFrames, activeTimeframe: pickTf.timeframe, setupCandidate });

  return {
    symbol,
    active_timeframe: pickTf.timeframe,
    status: "ok",
    decision,
    grade,
    score,
    confidence,
    evidence_tier: evidenceTier,
    direction: bias,
    market_bias: bias === "buy" ? "bullish" : bias === "sell" ? "bearish" : "neutral",
    market_condition: pickTf.marketCondition,
    opportunity_assessment: opportunityAssessment,
    decision_assessment: decisionAssessment,
    data_quality: dataQuality,
    missing_timeframes: missingFrames,
    stale_timeframes: staleFrames,
    htf_conflict: htfConflict,
    ltf_conflict: ltfConflict,
    confluences,
    conflicts,
    bullish_scenario: bullishScenario,
    bearish_scenario: bearishScenario,
    setup_candidate: setupCandidate,
    what_would_change: whatWouldChange,
    confirmations: {
      higher_timeframe_alignment: !htfConflict && macroFrame?.direction === bias && bias !== "none",
      setup_15m_alignment: setupFrame.direction === bias && bias !== "none",
      entry_5m_alignment: execFrame.direction === bias && bias !== "none",
      refinement_1m_alignment: m1?.status === "ok" ? m1.direction === bias && bias !== "none" : false,
      daily_context_conflict: Boolean(d1?.status === "ok" && d1.direction !== "none" && bias !== "none" && d1.direction !== bias),
      liquidity_sweep: hasSweep,
      market_structure_shift: Boolean(execFrame.bullishMss || execFrame.bearishMss),
      fair_value_gap: Boolean(activeFvg),
      order_block_candidate: Boolean(activeOb),
      premium_discount_alignment: pdAligned,
    },
    timeframes: analyzedFrames,
    scenario_drawings: scenarioDrawings,
    narrative: narrativeLines.join("\n"),
    generated_at: new Date().toISOString(),
  };
}
