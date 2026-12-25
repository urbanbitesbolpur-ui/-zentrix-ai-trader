import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}


const DEFAULT_AI_MODEL = "qwen/qwen3.8-max:free";
const ALLOWED_AI_MODELS = new Set(["qwen/qwen3.8-max:free", "moonshotai/kimi-k3.1-pro"]);

async function callOpenRouter(system: string, user: string, temperature: number, maxTokens: number, model = DEFAULT_AI_MODEL) {
  const apiKey = (Deno.env.get("OPENROUTER_API_KEY") || "").trim();
  const endpoint = "https://openrouter.ai/api/v1";
  if (!apiKey) throw new Error("OpenRouter is not configured. Add OPENROUTER_API_KEY in Supabase Edge Function Secrets.");
  const response = await fetch(endpoint + "/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://zentrix.ai",
      "X-Title": "ZENTRIX AI Trader"
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature, max_tokens: maxTokens, top_p: 0.9, stream: false
    })
  });
  const responseText = await response.text();
  let json: any = {};
  try { json = responseText ? JSON.parse(responseText) : {}; } catch { /* retain raw response for diagnostics */ }
  if (!response.ok) {
    const detail = json?.error?.message ?? json?.message ?? responseText ?? "";
    const safeDetail = String(detail).replaceAll("\\r", " ").replaceAll("\\n", " ").slice(0, 500);
    if (response.status === 401) {
      let credentialCheckStatus = 0;
      let credentialCheckError = "";
      try {
        const check = await fetch(endpoint + "/key", {
          method: "GET",
          headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" }
        });
        credentialCheckStatus = check.status;
        if (!check.ok) {
          const checkBody = await check.text();
          let checkJson: any = {};
          try { checkJson = checkBody ? JSON.parse(checkBody) : {}; } catch { /* ignore non-JSON */ }
          credentialCheckError = String(checkJson?.error?.message ?? checkJson?.message ?? "").slice(0, 200);
        } else {
          await check.text();
        }
      } catch (checkError) {
        credentialCheckError = String((checkError as any)?.message ?? checkError).slice(0, 200);
      }
      const keyShapeValid = /^sk-or-v1-[0-9a-f]{64}$/.test(apiKey);
      console.error("ZENTRIX OpenRouter credential diagnostic", {
        keyPresent: Boolean(apiKey),
        keyLength: apiKey.length,
        keyShapeValid,
        chatStatus: response.status,
        keyCheckStatus: credentialCheckStatus,
        credentialCheckError
      });
      throw new Error("OpenRouter API HTTP 401: " + safeDetail + " (credential-check HTTP " + credentialCheckStatus + "; expected key format " + (keyShapeValid ? "valid" : "invalid") + ")");
    }
    throw new Error("OpenRouter API HTTP " + response.status + (safeDetail ? ": " + safeDetail : ""));
  }
  const content = json?.choices?.[0]?.message?.content;
  const answer = typeof content === "string" ? content.trim()
    : Array.isArray(content) ? content.map((part: any) => typeof part === "string" ? part : part?.text ?? "").join("\n").trim() : "";
  if (!answer) throw new Error(model + " returned an empty answer");
  return { answer, model: json?.model ?? model };
}
async function streamOpenRouterResponse(system: string, user: string, temperature: number, maxTokens: number, model = DEFAULT_AI_MODEL): Promise<Response> {
  const apiKey = (Deno.env.get("OPENROUTER_API_KEY") || "").trim();
  if (!apiKey) return reply({ error: "OpenRouter is not configured", code: "AI_NOT_CONFIGURED" }, 503);
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://zentrix.ai",
      "X-Title": "ZENTRIX AI Trader",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature,
      max_tokens: maxTokens,
      top_p: 0.9,
      stream: true,
    }),
  });
  if (!response.ok) {
    const body = await response.text();
    let detail = body;
    try { detail = JSON.parse(body)?.error?.message ?? body; } catch (_) {}
    console.error("ZENTRIX OpenRouter streaming request failed", { status: response.status, detail: String(detail).slice(0, 300) });
    return reply({ error: "OpenRouter request failed", detail: String(detail).slice(0, 300), code: "AI_PROVIDER_REQUEST_FAILED" }, 502);
  }
  if (!response.body) return reply({ error: "OpenRouter returned no response stream" }, 502);
  return new Response(response.body, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
type Bar = { time: number; observedAt: number; open: number; high: number; low: number; close: number; quality: string; delayed: boolean; closed: boolean };
const num = (v: unknown) => v === null || v === undefined ? NaN : Number(v);
const isFiniteBar = (b: Bar) => [b.open, b.high, b.low, b.close].every(Number.isFinite) &&
  b.high >= Math.max(b.open, b.close, b.low) && b.low <= Math.min(b.open, b.close, b.high);

function normalize(rows: any[], timeframe: string): Bar[] {
  const seconds = ({ "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 } as Record<string, number>)[timeframe] ?? 60;
  return rows.map((r) => {
    const observedAt = new Date(r.observed_at).getTime();
    const metadataOpen = r.raw_metadata?.candle_open ? Date.parse(String(r.raw_metadata.candle_open)) : NaN;
    return {
      time: Number.isFinite(metadataOpen) ? metadataOpen : observedAt - seconds * 1000,
      observedAt,
      open: num(r.open_price), high: num(r.high_price), low: num(r.low_price), close: num(r.close_price),
      quality: String(r.quality_status), delayed: Boolean(r.is_delayed), closed: r.raw_metadata?.closed_candle === true,
    };
  }).filter((bar) =>
    Number.isFinite(bar.time) && Number.isFinite(bar.observedAt) &&
    bar.quality === "valid" && !bar.delayed && bar.closed && isFiniteBar(bar)
  ).sort((a, b) => a.time - b.time)
    .filter((bar, index, sorted) => index === 0 || bar.time !== sorted[index - 1].time);
}

function emaSeries(values: number[], period: number): Array<number | null> {
  const output: Array<number | null> = Array(values.length).fill(null);
  if (values.length < period || period < 1) return output;
  const seed = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  output[period - 1] = seed;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) output[i] = values[i] * alpha + (output[i - 1] as number) * (1 - alpha);
  return output;
}

function rsiSeries(values: number[], period = 14): Array<number | null> {
  const output: Array<number | null> = Array(values.length).fill(null);
  if (values.length <= period) return output;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gain += change; else loss -= change;
  }
  gain /= period; loss /= period;
  output[period] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(0, change)) / period;
    loss = (loss * (period - 1) + Math.max(0, -change)) / period;
    output[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return output;
}

function calculateIndicators(bars: Bar[]) {
  if (!bars.length) return { status: "insufficient_data" };
  const closes = bars.map(bar => bar.close);
  const ema20Series = emaSeries(closes, 20), ema50Series = emaSeries(closes, 50), ema200Series = emaSeries(closes, 200);
  const last = (values: Array<number | null>) => values.at(-1) ?? null;
  const rsiValues = rsiSeries(closes, 14);
  const rsi14 = rsiValues.at(-1) ?? null;
  let atr14: number | null = null, adx14: number | null = null, plusDi14: number | null = null, minusDi14: number | null = null;
  const trueRanges: number[] = [], plusMoves: number[] = [], minusMoves: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const current = bars[i], previous = bars[i - 1];
    trueRanges.push(Math.max(current.high - current.low, Math.abs(current.high - previous.close), Math.abs(current.low - previous.close)));
    const up = current.high - previous.high, down = previous.low - current.low;
    plusMoves.push(up > down && up > 0 ? up : 0);
    minusMoves.push(down > up && down > 0 ? down : 0);
  }
  if (trueRanges.length >= 14) {
    atr14 = trueRanges.slice(0, 14).reduce((sum, value) => sum + value, 0) / 14;
    for (let i = 14; i < trueRanges.length; i++) atr14 = ((atr14 as number) * 13 + trueRanges[i]) / 14;
  }
  if (trueRanges.length >= 27) {
    let trSmooth = trueRanges.slice(0, 14).reduce((sum, value) => sum + value, 0);
    let plusSmooth = plusMoves.slice(0, 14).reduce((sum, value) => sum + value, 0);
    let minusSmooth = minusMoves.slice(0, 14).reduce((sum, value) => sum + value, 0);
    const dxValues: number[] = [];
    for (let i = 13; i < trueRanges.length; i++) {
      if (i > 13) {
        trSmooth = trSmooth - trSmooth / 14 + trueRanges[i];
        plusSmooth = plusSmooth - plusSmooth / 14 + plusMoves[i];
        minusSmooth = minusSmooth - minusSmooth / 14 + minusMoves[i];
      }
      const pdi = trSmooth > 0 ? 100 * plusSmooth / trSmooth : 0;
      const mdi = trSmooth > 0 ? 100 * minusSmooth / trSmooth : 0;
      plusDi14 = pdi; minusDi14 = mdi;
      dxValues.push(pdi + mdi > 0 ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0);
    }
    if (dxValues.length >= 14) {
      adx14 = dxValues.slice(0, 14).reduce((sum, value) => sum + value, 0) / 14;
      for (let i = 14; i < dxValues.length; i++) adx14 = ((adx14 as number) * 13 + dxValues[i]) / 14;
    }
  }
  const ema12 = emaSeries(closes, 12), ema26 = emaSeries(closes, 26);
  const macdValues: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (ema12[i] !== null && ema26[i] !== null) macdValues.push((ema12[i] as number) - (ema26[i] as number));
  }
  const macdSignalSeries = emaSeries(macdValues, 9);
  const macdLine = macdValues.at(-1) ?? null, macdSignal = last(macdSignalSeries);
  const recent = closes.slice(-20);
  let bollinger: Record<string, number> | null = null;
  if (recent.length === 20) {
    const mean = recent.reduce((sum, value) => sum + value, 0) / recent.length;
    const variance = recent.reduce((sum, value) => sum + (value - mean) ** 2, 0) / recent.length;
    const deviation = Math.sqrt(variance);
    bollinger = { middle: mean, upper: mean + 2 * deviation, lower: mean - 2 * deviation };
  }
  const rangeBars = bars.length >= 21 ? bars.slice(-21, -1) : [];
  const donchian20 = rangeBars.length === 20 ? {
    high: Math.max(...rangeBars.map(bar => bar.high)),
    low: Math.min(...rangeBars.map(bar => bar.low)),
  } : null;
  const lastClose = closes.at(-1) as number;
  const breakoutStatus = donchian20
    ? lastClose > donchian20.high ? "close_above_prior_20_bar_high"
      : lastClose < donchian20.low ? "close_below_prior_20_bar_low" : "inside_prior_20_bar_range"
    : "insufficient_history";
  const swingBars = bars.slice(-60);
  const swingHigh = swingBars.length ? Math.max(...swingBars.map(bar => bar.high)) : null;
  const swingLow = swingBars.length ? Math.min(...swingBars.map(bar => bar.low)) : null;
  const swingRange = swingHigh !== null && swingLow !== null ? swingHigh - swingLow : 0;
  const fibRatios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
  const fibonacci = swingRange > 0 ? {
    range_high: swingHigh, range_low: swingLow,
    retracement_after_up_move: Object.fromEntries(fibRatios.map(ratio => [String(ratio), Number((swingHigh! - swingRange * ratio).toFixed(8))])),
    retracement_after_down_move: Object.fromEntries(fibRatios.map(ratio => [String(ratio), Number((swingLow! + swingRange * ratio).toFixed(8))])),
    note: "Rolling 60-bar range reference; not a confirmed Elliott impulse or standalone entry signal.",
  } : null;
  const swingHighs: Array<{ index: number; time: number; price: number; rsi: number }> = [];
  const swingLows: Array<{ index: number; time: number; price: number; rsi: number }> = [];
  for (let i = 2; i < bars.length - 2; i++) {
    const bar = bars[i], left = bars.slice(i - 2, i), right = bars.slice(i + 1, i + 3), rsi = rsiValues[i];
    if (rsi === null) continue;
    if (left.every(item => bar.high > item.high) && right.every(item => bar.high >= item.high)) swingHighs.push({ index: i, time: bar.time, price: bar.high, rsi });
    if (left.every(item => bar.low < item.low) && right.every(item => bar.low <= item.low)) swingLows.push({ index: i, time: bar.time, price: bar.low, rsi });
  }
  const priorHighs = swingHighs.slice(-2), priorLows = swingLows.slice(-2);
  const bearishDivergence = priorHighs.length === 2 && priorHighs[1].price > priorHighs[0].price && priorHighs[1].rsi < priorHighs[0].rsi;
  const bullishDivergence = priorLows.length === 2 && priorLows[1].price < priorLows[0].price && priorLows[1].rsi > priorLows[0].rsi;
  const rsiDivergence = bearishDivergence
    ? { status: "potential_bearish_divergence", previous: priorHighs[0], recent: priorHighs[1] }
    : bullishDivergence
      ? { status: "potential_bullish_divergence", previous: priorLows[0], recent: priorLows[1] }
      : { status: "no_confirmed_divergence", note: "Only the latest two confirmed price pivots with available RSI values are compared." };
  const e20 = last(ema20Series), e50 = last(ema50Series), e200 = last(ema200Series);
  const trend = e20 !== null && e50 !== null
    ? (e20 > e50 && closes.at(-1)! > e20 ? "bullish" : e20 < e50 && closes.at(-1)! < e20 ? "bearish" : "mixed")
    : "insufficient_history";
  return {
    status: "computed_from_validated_ohlc",
    ema: { ema20: e20, ema50: e50, ema200: e200, trend },
    momentum: {
      rsi14: rsi14 === null ? null : Number(rsi14.toFixed(2)),
      rsi14_divergence: rsiDivergence,
      macd: macdLine === null || macdSignal === null ? null : {
        line: Number(macdLine.toFixed(8)), signal: Number(macdSignal.toFixed(8)),
        histogram: Number((macdLine - macdSignal).toFixed(8)),
      },
    },
    volatility: { atr14: atr14 === null ? null : Number(atr14.toFixed(8)), adx14: adx14 === null ? null : Number(adx14.toFixed(2)), plus_di14: plusDi14 === null ? null : Number(plusDi14.toFixed(2)), minus_di14: minusDi14 === null ? null : Number(minusDi14.toFixed(2)), bollinger20_2: bollinger },
    breakout_reference: { donchian20, status: breakoutStatus },
    fibonacci_retracement: fibonacci,
    volume_based_metrics: { available: false, reason: "The current validated candle feed supplies OHLC but no volume field; VWAP, OBV and volume profile are not calculated." },
  };
}

function pivots(bars: Bar[], left = 2, right = 2) {
  const highs: number[] = [], lows: number[] = [];
  for (let i = left; i < bars.length - right; i++) {
    const h = bars[i].high, l = bars[i].low;
    if (bars.slice(i-left, i+right+1).every((b, j) => j === left || h > b.high)) highs.push(i);
    if (bars.slice(i-left, i+right+1).every((b, j) => j === left || l < b.low)) lows.push(i);
  }
  return { highs, lows };
}

type StructureResult = {
  direction: string; priorTrend: string; rangeHigh: number; rangeLow: number; midpoint: number;
  premiumDiscount: string; sweepLow: boolean; sweepHigh: boolean; bullishMss: boolean; bearishMss: boolean;
  bullishBos: boolean; bearishBos: boolean; bullishFvg: boolean; bearishFvg: boolean;
  orderBlock: { low: number; high: number } | null;
  fvg: { low: number; high: number; direction: string; status: string } | null;
  drawings: Array<Record<string, unknown>>; lastClose: number; lastObservedAt: number;
};

function structure(bars: Bar[], timeframe: string): StructureResult {
  const p = pivots(bars, timeframe === "1m" ? 3 : 2, timeframe === "1m" ? 3 : 2);
  const last = bars[bars.length - 1];
  const highIdx = p.highs.slice(-2), lowIdx = p.lows.slice(-2);
  const prevHighIdx = p.highs[p.highs.length - 1], prevLowIdx = p.lows[p.lows.length - 1];
  const prevHigh = prevHighIdx !== undefined ? bars[prevHighIdx].high : NaN;
  const prevLow = prevLowIdx !== undefined ? bars[prevLowIdx].low : NaN;
  const rangeStartIndex = Math.max(0, bars.length - 30);
  const range = bars.slice(rangeStartIndex);
  const rangeHigh = Math.max(...range.map(b => b.high));
  const rangeLow = Math.min(...range.map(b => b.low));
  const midpoint = (rangeHigh + rangeLow) / 2;
  const lastTwoHighs = highIdx.slice(-2).map(i => bars[i].high);
  const lastTwoLows = lowIdx.slice(-2).map(i => bars[i].low);
  const priorTrend = lastTwoHighs.length === 2 && lastTwoLows.length === 2
    ? lastTwoHighs[1] > lastTwoHighs[0] && lastTwoLows[1] > lastTwoLows[0] ? "bullish"
    : lastTwoHighs[1] < lastTwoHighs[0] && lastTwoLows[1] < lastTwoLows[0] ? "bearish" : "neutral"
    : "unknown";
  const previousClose = bars[bars.length - 2]?.close ?? last.close;
  const aboveHigh = Number.isFinite(prevHigh) && last.close > prevHigh;
  const belowLow = Number.isFinite(prevLow) && last.close < prevLow;
  const breakUp = aboveHigh && previousClose <= prevHigh;
  const breakDown = belowLow && previousClose >= prevLow;
  const bullishMss = breakUp && priorTrend === "bearish";
  const bearishMss = breakDown && priorTrend === "bullish";
  const bullishBos = breakUp && !bullishMss;
  const bearishBos = breakDown && !bearishMss;
  const sweepLow = Number.isFinite(prevLow) && last.low < prevLow && last.close > prevLow;
  const sweepHigh = Number.isFinite(prevHigh) && last.high > prevHigh && last.close < prevHigh;
  let fvg: null | { direction: string; low: number; high: number; startTime: number; status: string; evidence: string } = null;
  const scanStart = Math.max(2, bars.length - 30);
  for (let i = scanStart; i < bars.length; i++) {
    const a = bars[i - 2], c = bars[i];
    if (a.high < c.low) {
      const low = a.high, high = c.low, later = bars.slice(i + 1);
      const fullyFilled = later.some(b => b.low <= low), touched = later.some(b => b.low <= high);
      if (!fullyFilled) fvg = { direction: "buy", low, high, startTime: a.time, status: touched ? "partially_mitigated" : "active", evidence: "Three-candle bullish imbalance: the first candle high is below the third candle low." };
    }
    if (a.low > c.high) {
      const low = c.high, high = a.low, later = bars.slice(i + 1);
      const fullyFilled = later.some(b => b.high >= high), touched = later.some(b => b.high >= low);
      if (!fullyFilled) fvg = { direction: "sell", low, high, startTime: a.time, status: touched ? "partially_mitigated" : "active", evidence: "Three-candle bearish imbalance: the first candle low is above the third candle high." };
    }
  }
  const bullishFvg = Boolean(fvg && fvg.direction === "buy");
  const bearishFvg = Boolean(fvg && fvg.direction === "sell");
  const direction = aboveHigh || sweepLow ? "buy" : belowLow || sweepHigh ? "sell" : priorTrend === "bullish" ? "buy" : priorTrend === "bearish" ? "sell" : "none";
  let orderBlock: null | { low: number; high: number; startTime: number; status: string; evidence: string } = null;
  if (breakUp || breakDown) {
    const breakDirection = breakUp ? "buy" : "sell";
    const from = Math.max(0, bars.length - 12);
    let idx = -1;
    for (let i = bars.length - 2; i >= from; i--) {
      const opposite = breakDirection === "buy" ? bars[i].close < bars[i].open : bars[i].close > bars[i].open;
      if (opposite) { idx = i; break; }
    }
    if (idx >= 0) {
      const ob = bars[idx];
      const invalidated = breakDirection === "buy" ? bars.slice(idx + 1).some(b => b.low < ob.low) : bars.slice(idx + 1).some(b => b.high > ob.high);
      if (!invalidated) orderBlock = { low: ob.low, high: ob.high, startTime: ob.time, status: "active", evidence: "Last opposing candle before the newly confirmed directional structure break; invalidated if price breaches its far edge." };
    }
  }
  const seconds = ({ "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 } as Record<string, number>)[timeframe] ?? 60;
  const endTime = Math.floor(last.time / 1000) + seconds * 20;
  const drawings: Array<Record<string, unknown>> = [];
  for (const i of highIdx.slice(-1)) {
    const b = bars[i];
    drawings.push({ id: timeframe + "-bsl-" + i, type: "liquidity", timeframe, price: b.high, startTime: Math.floor(b.time / 1000), endTime, direction: "sell", label: "BSL · swing high", status: "active", evidence: "Prior confirmed swing high; a liquidity reference, not proof of resting orders." });
  }
  for (const i of lowIdx.slice(-1)) {
    const b = bars[i];
    drawings.push({ id: timeframe + "-ssl-" + i, type: "liquidity", timeframe, price: b.low, startTime: Math.floor(b.time / 1000), endTime, direction: "buy", label: "SSL · swing low", status: "active", evidence: "Prior confirmed swing low; a liquidity reference, not proof of resting orders." });
  }
  drawings.push(
    { id: timeframe + "-range-high", type: "range", timeframe, price: rangeHigh, startTime: Math.floor(range[0].time / 1000), endTime, direction: "sell", label: "Range high", status: "active", evidence: "Highest high in the latest 30 candles." },
    { id: timeframe + "-equilibrium", type: "range", timeframe, price: midpoint, startTime: Math.floor(range[0].time / 1000), endTime, direction: "neutral", label: "Equilibrium 50%", status: "active", evidence: "Midpoint of the latest 30-candle high-low range." },
    { id: timeframe + "-range-low", type: "range", timeframe, price: rangeLow, startTime: Math.floor(range[0].time / 1000), endTime, direction: "buy", label: "Range low", status: "active", evidence: "Lowest low in the latest 30 candles." },
    { id: timeframe + "-premium-zone", type: "premium_zone", timeframe, priceLow: midpoint, priceHigh: rangeHigh, startTime: Math.floor(range[0].time / 1000), endTime, direction: "sell", label: "Premium zone", status: "active", evidence: "Upper half of the latest 30-candle dealing range." },
    { id: timeframe + "-discount-zone", type: "discount_zone", timeframe, priceLow: rangeLow, priceHigh: midpoint, startTime: Math.floor(range[0].time / 1000), endTime, direction: "buy", label: "Discount zone", status: "active", evidence: "Lower half of the latest 30-candle dealing range." }
  );
  if (breakUp && lowIdx.length >= 2) {
    const newer = bars[lowIdx[lowIdx.length - 1]], older = bars[lowIdx[lowIdx.length - 2]];
    if (newer.low > older.low) drawings.push({ id: timeframe + "-inducement-low-" + Math.floor(newer.time / 1000), type: "inducement", timeframe, price: newer.low, startTime: Math.floor(newer.time / 1000), endTime, direction: "buy", label: "Potential inducement low", status: "heuristic", evidence: "A minor higher swing low formed before the bullish break; this is a price-action heuristic, not proof of resting orders." });
  }
  if (breakDown && highIdx.length >= 2) {
    const newer = bars[highIdx[highIdx.length - 1]], older = bars[highIdx[highIdx.length - 2]];
    if (newer.high < older.high) drawings.push({ id: timeframe + "-inducement-high-" + Math.floor(newer.time / 1000), type: "inducement", timeframe, price: newer.high, startTime: Math.floor(newer.time / 1000), endTime, direction: "sell", label: "Potential inducement high", status: "heuristic", evidence: "A minor lower swing high formed before the bearish break; this is a price-action heuristic, not proof of resting orders." });
  }
  if (breakUp || breakDown) {
    const event = breakUp ? (bullishMss ? "MSS / CHoCH" : "BOS") : (bearishMss ? "MSS / CHoCH" : "BOS");
    drawings.push({ id: timeframe + "-structure-" + Math.floor(last.time / 1000), type: "event", timeframe, event, time: Math.floor(last.time / 1000), price: last.close, direction: breakUp ? "buy" : "sell", label: event + (breakUp ? " bullish" : " bearish"), status: "confirmed", evidence: "Candle close crossed the latest confirmed opposing swing level. Prior swing sequence: " + priorTrend + "." });
  }
  if (sweepLow) drawings.push({ id: timeframe + "-sweep-low-" + Math.floor(last.time / 1000), type: "event", timeframe, event: "LIQUIDITY SWEEP", time: Math.floor(last.time / 1000), price: last.low, direction: "buy", label: "SSL sweep", status: "confirmed", evidence: "Price traded below the latest confirmed swing low and closed back above it." });
  if (sweepHigh) drawings.push({ id: timeframe + "-sweep-high-" + Math.floor(last.time / 1000), type: "event", timeframe, event: "LIQUIDITY SWEEP", time: Math.floor(last.time / 1000), price: last.high, direction: "sell", label: "BSL sweep", status: "confirmed", evidence: "Price traded above the latest confirmed swing high and closed back below it." });
  if (fvg) drawings.push({ id: timeframe + "-fvg-" + fvg.startTime, type: "fvg", timeframe, priceLow: fvg.low, priceHigh: fvg.high, startTime: Math.floor(fvg.startTime / 1000), endTime, direction: fvg.direction, label: fvg.direction === "buy" ? "Bullish FVG" : "Bearish FVG", status: fvg.status, evidence: fvg.evidence });
  if (orderBlock) drawings.push({ id: timeframe + "-ob-" + orderBlock.startTime, type: "order_block", timeframe, priceLow: orderBlock.low, priceHigh: orderBlock.high, startTime: Math.floor(orderBlock.startTime / 1000), endTime, direction, label: direction === "buy" ? "Bullish order block" : "Bearish order block", status: orderBlock.status, evidence: orderBlock.evidence });
  return {
    direction, priorTrend, rangeHigh, rangeLow, midpoint,
    premiumDiscount: last.close < midpoint ? "discount" : "premium",
    sweepLow, sweepHigh, bullishMss, bearishMss, bullishBos, bearishBos, bullishFvg, bearishFvg,
    orderBlock: orderBlock ? { low: orderBlock.low, high: orderBlock.high } : null,
    fvg: fvg ? { low: fvg.low, high: fvg.high, direction: fvg.direction, status: fvg.status } : null,
    drawings, lastClose: last.close, lastObservedAt: last.observedAt,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  const cronToken = req.headers.get("x-zentrix-cron-token");

  try {
    const body = await req.json();
    const requestedModel = String(body?.model ?? DEFAULT_AI_MODEL).trim();
    if (!ALLOWED_AI_MODELS.has(requestedModel)) return reply({ error: "Unsupported AI model selected", allowed_models: [...ALLOWED_AI_MODELS] }, 400);
    const selectedModel = requestedModel;
    const symbol = String(body?.symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9._-]{3,24}$/.test(symbol)) return reply({ error: "A valid market symbol is required" }, 400);

    const url = Deno.env.get("SUPABASE_URL");
    const publishableMap = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    const secretMap = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const publishableKey = publishableMap.default;
    const secretKey = secretMap.default;
    if (!url || !secretKey) return reply({ error: "Supabase server configuration is incomplete" }, 503);
    const admin = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: cronAuth } = await admin.from("zentrix_cron_auth").select("secret").eq("id", 1).maybeSingle();
    const isCron = Boolean(cronToken && cronAuth?.secret && cronToken === cronAuth.secret);
    let userId: string;
    if (isCron) {
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "Private owner configuration is missing." }, 503);
      userId = ownerAccess.user_id;
    } else {
      if (!authHeader?.startsWith("Bearer ") || !publishableKey) return reply({ error: "Authentication required" }, 401);
      const userClient = createClient(url, publishableKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: userData, error: userError } = await userClient.auth.getUser();
      if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").eq("user_id", userData.user.id).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "This Zentrix workspace is private to its owner.", code: "PRIVATE_WORKSPACE" }, 403);
      userId = userData.user.id;
    }

    const userPrompt = String(body?.prompt ?? "").slice(0, 80000).trim();
    const explicitIctSmcMethod = /\b(ict|smc|smart money concepts|liquidity sweep|order block|fvg|fair value gap|bos|mss|premium discount)\b/i.test(userPrompt);

    if (body?.mode === "conversation_stream") {
      const chartContext = body?.chart_context && typeof body.chart_context === "object"
        ? JSON.stringify(body.chart_context).slice(0, 18000)
        : "";
      const conversationSystem = "You are Zentrix, a helpful, natural conversational assistant inside a chart-aware trading workspace. Answer the user's exact question directly and naturally. When VERIFIED CHART CONTEXT is supplied, treat it as the current stored analysis for that symbol and use it to answer follow-up questions. Clearly distinguish the last analysis from a live quote: it is not live unless a fresh market check confirms it. Never invent prices, candles, news, order flow, broker positions, or signals. If no chart context is supplied, do not pretend to see a chart. For a fresh market scan, the app must call the deterministic market-analysis engine; do not fabricate a scan. Keep replies concise, use short headings or bullets when useful, and never add execution-status boilerplate. Never claim to place trades or monitor continuously.";
      const contextualPrompt = userPrompt + (chartContext ? "\n\nVERIFIED CHART CONTEXT (prior engine result; not a live quote):\n" + chartContext : "");
      return await streamOpenRouterResponse(conversationSystem, contextualPrompt, 0.35, 1600, selectedModel);
    }

    // Ordinary chat and AI explanations use a server-side provider key.
    // The deterministic ICT/SMC engine remains the only source of market facts and verdicts.
    if (body?.mode === "conversation") {
      const provider = "openrouter";
      try {
        const chartContext = body?.chart_context && typeof body.chart_context === "object"
          ? JSON.stringify(body.chart_context).slice(0, 18000)
          : "";
        const conversationSystem = "You are Zentrix, a helpful, natural conversational assistant inside a chart-aware trading workspace. Answer the user's exact question directly and naturally. When VERIFIED CHART CONTEXT is supplied, treat it as the current stored analysis for that symbol and use it to answer follow-up questions such as 'what?', 'why?', 'explain that', or questions about marked structures. Clearly distinguish the last analysis from a live quote: it is not live unless a fresh market check confirms it. Never invent prices, candles, news, order flow, broker positions, or signals. If no chart context is supplied, do not pretend to see a chart. For a fresh market scan, the app must call the deterministic market-analysis engine; do not fabricate a scan. Keep replies concise, use short headings or bullets when useful, and never add execution-status boilerplate. Never claim to place trades or monitor continuously.";
        const contextualPrompt = userPrompt + (chartContext ? "\n\nVERIFIED CHART CONTEXT (prior engine result; not a live quote):\n" + chartContext : "");
        const result = await callOpenRouter(conversationSystem, contextualPrompt, 0.35, 1600, selectedModel);
        return reply({ ok: true, mode: "conversation", provider, model: result.model, analyst_response: result.answer });
      } catch (error) {
        const detail = String((error as any)?.message ?? error).slice(0, 300);
        console.error("ZENTRIX OpenRouter conversation request failed", { provider, detail });
        return reply({ error: "OpenRouter request failed", detail, code: "AI_PROVIDER_REQUEST_FAILED", provider }, 502);
      }
    }

    const openRouterConfigured = body?.skip_ai !== true && Boolean(Deno.env.get("OPENROUTER_API_KEY"));


    const [oandaPriceSource, twelvePriceSource] = await Promise.all([
      admin.from("data_sources").select("id,provider,status,terms_verified,last_success_at")
        .eq("provider", "OANDA v20").eq("data_category", "price").maybeSingle(),
      admin.from("data_sources").select("id,provider,status,terms_verified,last_success_at")
        .eq("provider", "Twelve Data").eq("data_category", "price").maybeSingle(),
    ]);
    if (oandaPriceSource.error || twelvePriceSource.error) throw new Error(oandaPriceSource.error?.message ?? twelvePriceSource.error?.message);
    const useOandaSource = symbol === "XAUUSD" || oandaPriceSource.data?.status === "connected";
    const sourceRecord = useOandaSource ? oandaPriceSource.data : twelvePriceSource.data;
    const sourceId = sourceRecord?.id ?? "00000000-0000-0000-0000-000000000000";
    const candleQuery = (timeframe: string, limit: number) => admin.from("market_data")
      .select("observed_at,open_price,high_price,low_price,close_price,quality_status,is_delayed,raw_metadata")
      .eq("source_id", sourceId).eq("instrument_symbol", symbol).eq("timeframe", timeframe)
      .order("observed_at", { ascending: false }).limit(limit);
    const [one, five, fifteen, thirty, hourly, fourHourly, daily, news, broker, calendar] = await Promise.all([
      candleQuery("1m", 250),
      candleQuery("5m", 250),
      candleQuery("15m", 200),
      candleQuery("30m", 200),
      candleQuery("1h", 100),
      candleQuery("4h", 150),
      candleQuery("1d", 100),
      admin.from("news_events").select("title,currency_code,impact,scheduled_at,status,provider,source_url")
        .gte("scheduled_at", new Date(Date.now() - 30 * 60_000).toISOString())
        .lte("scheduled_at", new Date(Date.now() + 30 * 60_000).toISOString())
        .in("impact", ["high", "medium"]),
      admin.from("broker_specs").select("is_verified,symbol,verified_at")
        .eq("user_id", userId).eq("symbol", symbol).eq("is_verified", true).limit(1),
      admin.from("data_sources").select("last_success_at")
        .eq("data_category", "news").eq("status", "connected").eq("terms_verified", true)
        .gte("last_success_at", new Date(Date.now() - 60 * 60_000).toISOString()).limit(1),
    ]);
    for (const result of [one, five, fifteen, thirty, hourly, fourHourly, daily, news, broker, calendar]) if (result.error) throw new Error(result.error.message);

    const m1 = normalize(one.data ?? [], "1m"), m5 = normalize(five.data ?? [], "5m"),
      m15 = normalize(fifteen.data ?? [], "15m"), m30 = normalize(thirty.data ?? [], "30m"),
      h1 = normalize(hourly.data ?? [], "1h"), h4 = normalize(fourHourly.data ?? [], "4h"),
      d1 = normalize(daily.data ?? [], "1d");
    // Compact, timestamped OHLC evidence lets the selected analyst inspect price action
    // across methods instead of relying only on precomputed ICT/SMC labels.
    const ohlcCandles = Object.fromEntries([
      ["1m", m1], ["5m", m5], ["15m", m15], ["30m", m30],
      ["1h", h1], ["4h", h4], ["1d", d1],
    ].map(([tf, bars]) => [tf, (bars as Bar[]).slice(-60).map(b => [
      Math.floor(b.time / 1000), b.open, b.high, b.low, b.close,
    ])]));
    const now = Date.now();
    const latest1 = m1[m1.length - 1], latest5 = m5[m5.length - 1], latest15 = m15[m15.length - 1],
      latest30 = m30[m30.length - 1], latestH1 = h1[h1.length - 1], latestH4 = h4[h4.length - 1],
      latestD1 = d1[d1.length - 1];
    const freshness = {
      "1m": Boolean(latest1 && now - latest1.observedAt >= 0 && now - latest1.observedAt <= 180_000),
      "5m": Boolean(latest5 && now - latest5.observedAt >= 0 && now - latest5.observedAt <= 7 * 60_000),
      "15m": Boolean(latest15 && now - latest15.observedAt >= 0 && now - latest15.observedAt <= 17 * 60_000),
      "30m": Boolean(latest30 && now - latest30.observedAt >= 0 && now - latest30.observedAt <= 32 * 60_000),
      "1h": Boolean(latestH1 && now - latestH1.observedAt >= 0 && now - latestH1.observedAt <= 62 * 60_000),
      "4h": Boolean(latestH4 && now - latestH4.observedAt >= 0 && now - latestH4.observedAt <= (4 * 60 + 10) * 60_000),
      "1d": Boolean(latestD1 && now - latestD1.observedAt >= 0 && now - latestD1.observedAt <= 72 * 60 * 60_000),
    };
    const validQuality = [...m1.slice(-60), ...m5.slice(-60), ...m15.slice(-30), ...m30.slice(-30),
      ...h1.slice(-30), ...h4.slice(-20), ...d1.slice(-20)]
      .every(b => b.quality === "valid" && !b.delayed);
    const enough = m1.length >= 50 && m5.length >= 50 && m15.length >= 30 &&
      m30.length >= 30 && h1.length >= 30 && h4.length >= 20 && d1.length >= 20;
    const sourceLastSuccess = sourceRecord?.last_success_at ? Date.parse(sourceRecord.last_success_at) : NaN;
    const sourceAgeMs = Number.isFinite(sourceLastSuccess) ? now - sourceLastSuccess : Infinity;
    const sourceFresh = Boolean(sourceRecord && sourceRecord.status === "connected" &&
      sourceAgeMs >= 0 && sourceAgeMs <= 10 * 60_000);
    const sourceTrusted = sourceFresh && sourceRecord?.terms_verified === true;
    const sourceValidation = {
      provider: sourceRecord?.provider ?? "unknown",
      status: sourceRecord?.status ?? "missing",
      terms_verified: sourceRecord?.terms_verified === true,
      last_success_at: sourceRecord?.last_success_at ?? null,
      age_seconds: Number.isFinite(sourceAgeMs) && sourceAgeMs >= 0 ? Math.round(sourceAgeMs / 1000) : null,
      fresh_for_reference_analysis: sourceFresh, terms_approved_for_current_use: sourceRecord?.terms_verified === true, trusted_for_trade_analysis: sourceTrusted,
    };
    const newsFresh = (calendar.data ?? []).length > 0;
    const newsBlocked = (news.data ?? []).some((e: any) =>
      e.impact === "high" && e.status !== "cancelled" &&
      (e.currency_code === "USD" || symbol.includes(e.currency_code ?? "___"))
    );

    let score = 0;
    let grade = "INVALID";
    let decision = "INSUFFICIENT_DATA";
    let dataQuality = "unavailable";
    let mandatory = false;
    let direction = "none";
    let detail: Record<string, unknown> = {};
    const checks: Array<{ check_key: string; label: string; result: string; evidence: string }> = [];

    if (enough && Object.values(freshness).every(Boolean) && validQuality && sourceFresh) {
      const s1 = structure(m1, "1m"), s5 = structure(m5, "5m"), s15 = structure(m15, "15m"),
        s30 = structure(m30, "30m"), sh1 = structure(h1, "1h"), sh4 = structure(h4, "4h"),
        sd1 = structure(d1, "1d");
      const technicalIndicators = {
        "1m": calculateIndicators(m1), "5m": calculateIndicators(m5),
        "15m": calculateIndicators(m15), "30m": calculateIndicators(m30),
        "1h": calculateIndicators(h1), "4h": calculateIndicators(h4), "1d": calculateIndicators(d1),
      };

      // This is the ICT/SMC structural filter, retained as one evidence family.
      // Adaptive and non-ICT requests must not treat it as a universal strategy veto.
      direction = sh1.direction;
      const higherAligned = direction !== "none" && sh4.direction === direction;
      const dailyConflict = direction !== "none" && sd1.direction !== "none" && sd1.direction !== direction;
      const aligned = higherAligned && !dailyConflict;
      const setupAligned = direction !== "none" && s15.direction === direction;
      const entryAligned = direction !== "none" && s5.direction === direction;
      const ltf = direction !== "none" && s1.direction === direction;
      const sweep = direction === "buy" ? (s15.sweepLow || s5.sweepLow) : direction === "sell" ? (s15.sweepHigh || s5.sweepHigh) : false;
      const mss = direction === "buy" ? s5.bullishMss : direction === "sell" ? s5.bearishMss : false;
      const fvg = direction === "buy" ? (s5.bullishFvg || s15.bullishFvg) : direction === "sell" ? (s5.bearishFvg || s15.bearishFvg) : false;
      const pd = direction === "buy" ? s15.premiumDiscount === "discount" : direction === "sell" ? s15.premiumDiscount === "premium" : false;
      const ob = Boolean(s15.orderBlock || s5.orderBlock);
      const noNews = newsFresh && !newsBlocked;
      score += aligned ? 20 : 0;
      score += setupAligned ? 15 : 0;
      score += entryAligned ? 15 : 0;
      score += ltf ? 10 : 0;
      score += sweep ? 10 : 0;
      score += mss ? 15 : 0;
      score += fvg ? 5 : 0;
      score += ob ? 5 : 0;
      score += pd ? 5 : 0;
      const directionalTrigger = mss || sweep || (direction === "buy" ? s5.bullishBos : direction === "sell" ? s5.bearishBos : false);
      const contextualSupport = fvg || ob || pd;
      mandatory = aligned && setupAligned && entryAligned && ltf && directionalTrigger && contextualSupport && noNews && sourceTrusted;
      const structureGrade = score >= 75 ? "A" : score >= 55 ? "B" : score >= 35 ? "C" : "INVALID";
      grade = sourceTrusted ? structureGrade : "INVALID";
      decision = sourceTrusted && mandatory && (structureGrade === "A" || structureGrade === "B") ? "WATCH" : "NO_TRADE";
      dataQuality = sourceTrusted ? "verified" : "partial";

      detail = {
        direction, market_bias: direction === "buy" ? "bullish" : direction === "sell" ? "bearish" : "neutral",
        score, grade, decision,
        methodology: "Adaptive multi-method evidence from validated OHLC: swing structure, momentum, trend, volatility and breakout references. ICT/SMC concepts are available but are not mandatory for the narrative. Volume-derived methods are unavailable without volume data.",
        method_modules: [
          { family: "trend", status: "calculated", methods: ["EMA 20/50/200", "ADX 14"] },
          { family: "momentum", status: "calculated", methods: ["RSI 14", "confirmed RSI divergence", "MACD 12/26/9"] },
          { family: "volatility", status: "calculated", methods: ["ATR 14", "Bollinger Bands 20/2"] },
          { family: "breakout", status: "calculated", methods: ["Prior 20-bar Donchian range"] },
          { family: "fibonacci", status: "reference_only", methods: ["Rolling 60-bar retracement references"], limitation: "Not a confirmed impulse or standalone signal." },
          { family: "market_structure", status: "calculated", methods: ["Confirmed swing pivots", "BOS/MSS", "FVG and order-block candidates", "Liquidity sweeps"] },
          { family: "volume", status: "unavailable", methods: ["VWAP", "OBV", "Volume profile", "Wyckoff volume-spread analysis"], limitation: "No trusted volume field is supplied by the current candle feed." },
          { family: "pattern_models", status: "qualitative_only", methods: ["Elliott wave", "Harmonic patterns", "Wyckoff phases"], limitation: "No deterministic validation module is implemented for these pattern families yet." },
        ],
        structural_filter: {
          method: "ICT/SMC structure",
          requested_by_user: explicitIctSmcMethod,
          decision,
          grade,
          score,
          mandatory_conditions_passed: mandatory,
          note: "This is one evidence family. Its grade and score apply only to the ICT/SMC structural filter, not to every trading methodology. It is not a universal veto for adaptive or non-ICT methods unless the user explicitly requests ICT/SMC.",
        },
        candle_format: "[unix_seconds, open, high, low, close]; last 60 validated closed candles per available timeframe.",
        ohlc_candles: ohlcCandles,
        technical_indicators: technicalIndicators,
        timeframes: { "1m": s1, "5m": s5, "15m": s15, "30m": s30, "1h": sh1, "4h": sh4, "1d": sd1 },
        timeframe_summary: {
          "1m": { bias: s1.direction === "buy" ? "bullish" : s1.direction === "sell" ? "bearish" : s1.priorTrend, last_close: s1.lastClose, range_high: s1.rangeHigh, equilibrium: s1.midpoint, range_low: s1.rangeLow, location: s1.premiumDiscount, bullish_bos: s1.bullishBos, bearish_bos: s1.bearishBos, bullish_mss: s1.bullishMss, bearish_mss: s1.bearishMss, liquidity_sweep_low: s1.sweepLow, liquidity_sweep_high: s1.sweepHigh, fvg: s1.fvg, order_block: s1.orderBlock },
          "5m": { bias: s5.direction === "buy" ? "bullish" : s5.direction === "sell" ? "bearish" : s5.priorTrend, last_close: s5.lastClose, range_high: s5.rangeHigh, equilibrium: s5.midpoint, range_low: s5.rangeLow, location: s5.premiumDiscount, bullish_bos: s5.bullishBos, bearish_bos: s5.bearishBos, bullish_mss: s5.bullishMss, bearish_mss: s5.bearishMss, liquidity_sweep_low: s5.sweepLow, liquidity_sweep_high: s5.sweepHigh, fvg: s5.fvg, order_block: s5.orderBlock },
          "15m": { bias: s15.direction === "buy" ? "bullish" : s15.direction === "sell" ? "bearish" : s15.priorTrend, last_close: s15.lastClose, range_high: s15.rangeHigh, equilibrium: s15.midpoint, range_low: s15.rangeLow, location: s15.premiumDiscount, bullish_bos: s15.bullishBos, bearish_bos: s15.bearishBos, bullish_mss: s15.bullishMss, bearish_mss: s15.bearishMss, liquidity_sweep_low: s15.sweepLow, liquidity_sweep_high: s15.sweepHigh, fvg: s15.fvg, order_block: s15.orderBlock },
          "30m": { bias: s30.direction === "buy" ? "bullish" : s30.direction === "sell" ? "bearish" : s30.priorTrend, last_close: s30.lastClose, range_high: s30.rangeHigh, equilibrium: s30.midpoint, range_low: s30.rangeLow, location: s30.premiumDiscount, bullish_bos: s30.bullishBos, bearish_bos: s30.bearishBos, bullish_mss: s30.bullishMss, bearish_mss: s30.bearishMss, liquidity_sweep_low: s30.sweepLow, liquidity_sweep_high: s30.sweepHigh, fvg: s30.fvg, order_block: s30.orderBlock },
          "1h": { bias: sh1.direction === "buy" ? "bullish" : sh1.direction === "sell" ? "bearish" : sh1.priorTrend, last_close: sh1.lastClose, range_high: sh1.rangeHigh, equilibrium: sh1.midpoint, range_low: sh1.rangeLow, location: sh1.premiumDiscount, bullish_bos: sh1.bullishBos, bearish_bos: sh1.bearishBos, bullish_mss: sh1.bullishMss, bearish_mss: sh1.bearishMss, liquidity_sweep_low: sh1.sweepLow, liquidity_sweep_high: sh1.sweepHigh, fvg: sh1.fvg, order_block: sh1.orderBlock },
          "4h": { bias: sh4.direction === "buy" ? "bullish" : sh4.direction === "sell" ? "bearish" : sh4.priorTrend, last_close: sh4.lastClose, range_high: sh4.rangeHigh, equilibrium: sh4.midpoint, range_low: sh4.rangeLow, location: sh4.premiumDiscount, bullish_bos: sh4.bullishBos, bearish_bos: sh4.bearishBos, bullish_mss: sh4.bullishMss, bearish_mss: sh4.bearishMss, liquidity_sweep_low: sh4.sweepLow, liquidity_sweep_high: sh4.sweepHigh, fvg: sh4.fvg, order_block: sh4.orderBlock },
          "1d": { bias: sd1.direction === "buy" ? "bullish" : sd1.direction === "sell" ? "bearish" : sd1.priorTrend, last_close: sd1.lastClose, range_high: sd1.rangeHigh, equilibrium: sd1.midpoint, range_low: sd1.rangeLow, location: sd1.premiumDiscount, bullish_bos: sd1.bullishBos, bearish_bos: sd1.bearishBos, bullish_mss: sd1.bullishMss, bearish_mss: sd1.bearishMss, liquidity_sweep_low: sd1.sweepLow, liquidity_sweep_high: sd1.sweepHigh, fvg: sd1.fvg, order_block: sd1.orderBlock },
        },
        confirmations: {
          higher_timeframe_alignment: aligned,
          setup_15m_alignment: setupAligned,
          entry_5m_alignment: entryAligned,
          refinement_1m_alignment: ltf,
          daily_context_conflict: dailyConflict,
          liquidity_sweep: sweep,
          market_structure_shift: mss,
          fair_value_gap: fvg,
          order_block_candidate: ob,
          premium_discount_alignment: pd,
          news_calendar_fresh: newsFresh,
          high_impact_news_clear: noNews
        },
        nearby_news: news.data ?? [],
        source_validation: sourceValidation,
        broker_spec_verified: (broker.data ?? []).length > 0,
        execution_note: "WATCH only. A verified broker specification, executable bid/ask, spread, risk calculation and minimum 1:3 reward-to-risk are required before an eligible plan can be created. No order is placed.",
      };

      checks.push(
        { check_key: "data_freshness", label: "Fresh closed candles across all seven timeframes", result: "pass", evidence: "All required timeframes passed freshness checks." },
        { check_key: "data_quality", label: "Structurally valid non-delayed candles", result: "pass", evidence: "OHLC values are valid and provider marks them non-delayed." },
        { check_key: "provider_terms", label: "Provider usage terms verified for this app", result: sourceTrusted ? "pass" : "fail", evidence: sourceTrusted ? "Provider terms are approved for the current app distribution." : "Fresh reference data is available, but provider terms are not approved for external app display. No trade candidate is allowed." },
        { check_key: "htf_alignment", label: "1H directional bias and 4H context", result: aligned ? "pass" : "fail", evidence: `1h bias=${direction}; 4h context=${sh4.direction}; 1d context=${sd1.direction}; daily conflict=${dailyConflict}.` },
        { check_key: "setup_15m", label: "15M setup alignment", result: setupAligned ? "pass" : "fail", evidence: `15m direction=${s15.direction}; sweep low/high=${s15.sweepLow}/${s15.sweepHigh}.` },
        { check_key: "entry_5m", label: "5M entry alignment", result: entryAligned ? "pass" : "fail", evidence: `5m direction=${s5.direction}; bullish/bearish MSS=${s5.bullishMss}/${s5.bearishMss}.` },
        { check_key: "refinement_1m", label: "1M entry refinement", result: ltf ? "pass" : "fail", evidence: `1m direction=${s1.direction}; required direction=${direction}.` },
        { check_key: "liquidity_sweep", label: "15M/5M liquidity sweep", result: sweep ? "pass" : "fail", evidence: `15m low/high=${s15.sweepLow}/${s15.sweepHigh}; 5m low/high=${s5.sweepLow}/${s5.sweepHigh}.` },
        { check_key: "mss", label: "5M market structure shift", result: mss ? "pass" : "fail", evidence: `5m bullish MSS=${s5.bullishMss}; bearish MSS=${s5.bearishMss}.` },
        { check_key: "fvg", label: "5M/15M fair value gap", result: fvg ? "pass" : "fail", evidence: `5m FVG=${JSON.stringify(s5.fvg)}; 15m FVG=${JSON.stringify(s15.fvg)}.` },
        { check_key: "premium_discount", label: "15M premium/discount location", result: pd ? "pass" : "fail", evidence: `15m location=${s15.premiumDiscount}.` },
        { check_key: "news_filter", label: "High-impact news window clear", result: !newsFresh ? "unknown" : noNews ? "pass" : "fail", evidence: !newsFresh ? "Calendar not synced in the last 60 minutes, so news risk is unknown." : noNews ? "No matching high-impact event within 30 minutes." : "High-impact event is within the 30 minute blackout window." },
        { check_key: "broker_specs", label: "Broker contract specification", result: (broker.data ?? []).length ? "pass" : "unknown", evidence: (broker.data ?? []).length ? "Verified broker specification exists." : "No verified broker specification; position sizing is disabled." },
      );
    } else {
      const stale = enough && !Object.values(freshness).every(Boolean);
      dataQuality = stale ? "stale" : (!sourceFresh || !validQuality) ? "unavailable" : "partial";
      decision = stale ? "NO_TRADE" : "INSUFFICIENT_DATA";
      grade = "INVALID";
      detail = {
        methodology: "Validated OHLC evidence is supplied for adaptive price-action analysis; indicators not computed by the engine must not be invented.",
        candle_format: "[unix_seconds, open, high, low, close]; last 60 validated closed candles per available timeframe.",
        ohlc_candles: ohlcCandles,
        technical_indicators: {
          "1m": calculateIndicators(m1), "5m": calculateIndicators(m5),
          "15m": calculateIndicators(m15), "30m": calculateIndicators(m30),
          "1h": calculateIndicators(h1), "4h": calculateIndicators(h4), "1d": calculateIndicators(d1),
        },
        available_bars: { "1m": m1.length, "5m": m5.length, "15m": m15.length, "30m": m30.length, "1h": h1.length, "4h": h4.length, "1d": d1.length },
        freshness, valid_quality: validQuality, source_validation: sourceValidation,
        reason: !enough ? "Insufficient candle history." : stale ? "One or more timeframes are stale." : !sourceFresh ? "Price provider sync is not recent." : "Candle quality is delayed, unverified or invalid.",
        decision: "No trade analysis is permitted until sufficient fresh verified market data is available.",
      };
      checks.push(
        { check_key: "data_history", label: "Sufficient candle history", result: enough ? "pass" : "fail", evidence: JSON.stringify({ "1m": m1.length, "5m": m5.length, "1h": h1.length }) },
        { check_key: "data_freshness", label: "Fresh market data", result: Object.values(freshness).every(Boolean) ? "pass" : "fail", evidence: JSON.stringify(freshness) },
        { check_key: "data_quality", label: "Verified non-delayed candle quality", result: validQuality ? "pass" : "fail", evidence: "Only valid, non-delayed candles can support a trade decision." },
      );
    }


    const marketPrompt = userPrompt || "Analyse the current market and tell me whether a trade is justified.";
    const safeContext = {
      symbol, decision, grade, score, data_quality: dataQuality,
      mandatory_conditions_passed: mandatory,
      structural_filter_requested: explicitIctSmcMethod,
      grade_applies_to: "ICT_SMC_STRUCTURAL_FILTER_ONLY",
      requested_methodology: explicitIctSmcMethod ? "ICT_SMC" : "ADAPTIVE_MULTI_METHOD",
      evidence: detail,
      checks,
      execution_mode: "manual_only",
      risk_rules: {
        risk_per_trade_percent: 0.5,
        daily_loss_limit_percent: 2,
        max_losing_trades_per_day: 2,
        max_simultaneous_positions: 1,
        minimum_reward_to_risk: "1:3",
        no_martingale: true,
        no_grid: true,
        no_averaging_down: true
      }
    };
    let analystResponse = "";
    let aiStatus = body?.skip_ai === true ? "puter_client" : openRouterConfigured ? "available" : "not_configured";
    if (openRouterConfigured) {
      try {
        const result = await callOpenRouter(
          "You are ZENTRIX, a professional multi-timeframe market analyst. Explain the market first and qualify a trade separately. Use only supplied engine evidence; never invent prices, candle events, news, indicators, order flow, entries, stops, targets or broker specifications. Use short headings and concise bullets. For every fresh market analysis, use: DECISION; MARKET BIAS; WHAT PRICE IS DOING; MULTI-TIMEFRAME READ with one concise bullet for each available timeframe (1m, 5m, 15m, 30m, 1h, 4h, 1d); IMPORTANT LEVELS with actual supplied liquidity, range and equilibrium values; BULLISH SCENARIO; BEARISH SCENARIO; TRADE QUALIFICATION; INVALIDATION / NEXT ACTION. If there is NO TRADE, still complete the market analysis. The deterministic decision is authoritative: never upgrade NO_TRADE or INSUFFICIENT_DATA. A WATCH is only a potential setup, never an instruction to enter. For stale or incomplete data, identify the exact unavailable timeframe. For an existing position, switch to POSITION MANAGEMENT; do not pretend to see or control the broker position. Never claim a trade was executed or continuous monitoring exists unless confirmed.",
          "User request: " + marketPrompt + "\n\nVerified engine output (treat as the only factual source): " + JSON.stringify(safeContext),
          0.2,
          1200,
          selectedModel
        );
        analystResponse = result.answer;
      } catch (aiError) {
        aiStatus = "provider_error";
        console.error("ZENTRIX OpenRouter explanation failed; deterministic engine result is retained", aiError);
      }
    }

    if (!analystResponse) {
      const decisionLabel = explicitIctSmcMethod
        ? decision === "WATCH" ? (direction === "buy" ? "BUY CANDIDATE" : "SELL CANDIDATE") : decision === "INSUFFICIENT_DATA" ? "ANALYSIS UNAVAILABLE" : "NO TRADE"
        : "ADAPTIVE MULTI-METHOD REVIEW";
      const frames = (detail as any).timeframes ?? {};
      const frameLine = (tf: string, s: any) => tf + ": " +
        (s.direction === "buy" ? "bullish structure" : s.direction === "sell" ? "bearish structure" : s.priorTrend === "bullish" ? "bullish prior swing trend" : s.priorTrend === "bearish" ? "bearish prior swing trend" : "mixed / neutral") +
        "; close " + s.lastClose + "; price in " + s.premiumDiscount + "; range " + s.rangeLow + "–" + s.rangeHigh + "; EQ " + s.midpoint +
        (s.bullishMss ? "; bullish MSS confirmed" : s.bearishMss ? "; bearish MSS confirmed" : s.bullishBos ? "; bullish BOS confirmed" : s.bearishBos ? "; bearish BOS confirmed" : "") +
        (s.sweepLow ? "; SSL sweep confirmed" : s.sweepHigh ? "; BSL sweep confirmed" : "") +
        (s.fvg ? "; " + s.fvg.direction + " FVG " + s.fvg.status + " at " + s.fvg.low + "–" + s.fvg.high : "") + ".";
      const lines = [
        "DECISION — " + decisionLabel,
        "MARKET BIAS — " + (direction === "buy" ? "Bullish" : direction === "sell" ? "Bearish" : "Neutral / mixed") + " from the 1H directional timeframe, with 4H/1D context. Directional context is not an entry signal.",
        "DATA QUALITY — " + dataQuality + ".",
        "MARKET STRUCTURE — The market read is reported independently from the entry filter. A missing entry trigger does not mean there is no trend or no useful structure.",
        "MULTI-TIMEFRAME READ"
      ];
      for (const tf of ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]) if (frames[tf]) lines.push("- " + frameLine(tf, frames[tf]));
      const five = frames["5m"];
      const drawings = Object.values(frames).flatMap((s: any) => Array.isArray(s.drawings) ? s.drawings : []) as any[];
      const liquidity = drawings.filter(d => d.type === "liquidity").slice(-8);
      lines.push("IMPORTANT LEVELS");
      if (five) lines.push("- 5m range high " + five.rangeHigh + "; equilibrium " + five.midpoint + "; range low " + five.rangeLow + ".");
      for (const d of liquidity) lines.push("- " + d.label + ": " + d.price + " (" + d.timeframe + " reference).");
      if (explicitIctSmcMethod) {
        lines.push("ICT/SMC TRADE QUALIFICATION");
        lines.push("- " + (decision === "WATCH" ? "A potential ICT/SMC structural setup passed the configured filter. It is not an instruction to enter." : "The ICT/SMC filter did not qualify a trade. The market analysis above remains valid as context."));
        lines.push("- " + (mandatory ? "The configured structural and data gates passed." : "The configured ICT/SMC setup gates did not all pass."));
        lines.push("NEXT ACTION");
        lines.push("- " + (decision === "WATCH" ? "Verify broker bid/ask, spread, contract specifications, news risk and position sizing before considering a manual trade." : "Wait for the requested structural conditions; do not force an entry."));
      } else {
        lines.push("METHOD REVIEW");
        lines.push("- This is an evidence pack, not a universal BUY/SELL/NO-TRADE signal. The ICT/SMC structural filter is shown separately and is not a veto for other methods.");
        lines.push("- Calculated modules: EMA, RSI and divergence, MACD, ADX, ATR, Bollinger Bands, Donchian breakout references and rolling Fibonacci levels.");
        lines.push("- Volume-based methods and deterministic Elliott/harmonic/Wyckoff validation are unavailable with the current feed.");
        lines.push("NEXT ACTION");
        lines.push("- Select or let the AI choose a suitable method; require verified data and a fresh, clear economic calendar before any trade qualification.");
      }
      analystResponse = lines.join("\n");
    }

    const { data: run, error: runError } = await admin.from("analysis_runs").insert({
      user_id: userId,
      instrument_symbol: symbol,
      timeframe_context: {
        inspected: ["1m", "5m", "15m", "30m", "1h", "4h", "1d"],
        structural_filter: explicitIctSmcMethod ? "explicitly_requested" : "evidence_only",
        inspected_at: new Date().toISOString(),
      },
      strategy_name: explicitIctSmcMethod ? "ICT_SMC_STRUCTURAL_FILTER" : "ADAPTIVE_MULTI_METHOD_EVIDENCE",
      grade, health_score: score,
      confidence_note: !explicitIctSmcMethod ? "Adaptive multi-method evidence recorded. The ICT/SMC structural filter is retained as one evidence family, not a universal veto." : decision === "WATCH" ? "ICT/SMC structural filter indicates a candidate only; execution gates are not yet satisfied." : "ICT/SMC structural filter did not qualify a candidate; required conditions are missing.",
      data_quality: dataQuality,
      mandatory_conditions_passed: mandatory,
      decision,
      analysis: detail,
    }).select("id").single();
    if (runError || !run) throw new Error(runError?.message ?? "Analysis record could not be saved");

    const checkRows = checks.map(c => ({ ...c, user_id: userId, analysis_run_id: run.id }));
    if (checkRows.length) {
      const { error: checksError } = await admin.from("setup_checks").insert(checkRows);
      if (checksError) throw new Error(checksError.message);
    }

    if (explicitIctSmcMethod && decision === "WATCH" && (grade === "A+" || grade === "A")) {
      const alertSince = new Date(Date.now() - 15 * 60_000).toISOString();
      const { data: recentAlert, error: recentAlertError } = await admin.from("alerts")
        .select("id").eq("user_id", userId).eq("related_symbol", symbol).eq("alert_type", "setup")
        .gte("created_at", alertSince).limit(1).maybeSingle();
      if (recentAlertError) console.error("Recent alert lookup failed", recentAlertError.message);
      if (!recentAlert && !recentAlertError) {
      const { error: alertError } = await admin.from("alerts").insert({
        user_id: userId,
        alert_type: "setup",
        severity: grade === "A+" ? "critical" : "warning",
        title: `${grade} ${direction.toUpperCase()} setup candidate: ${symbol}`,
        message: "Structure conditions passed. WATCH only: broker verification, executable pricing and risk checks are still required.",
        related_symbol: symbol,
        related_analysis_id: run.id,
        source_timestamp: new Date().toISOString(),
      });
      if (alertError) console.error("Alert insert failed", alertError.message);
      }
    }

    return reply({
      ok: true, analysis_id: run.id, symbol, grade, score, decision, data_quality: dataQuality,
      analyst_response: analystResponse || null,
      ai_status: aiStatus,
      mandatory_conditions_passed: mandatory, checks, analysis: detail,
      execution_mode: "manual_only",
      note: "This engine never places trades. It does not infer volume, CVD, footprint or institutional order flow from OHLC candles. A WATCH is not an instruction to enter.",
    });
  } catch (error) {
    console.error("Zentrix analysis failed", error);
    return reply({ error: "Analysis failed safely", detail: String(error).slice(0, 400) }, 500);
  }
});
