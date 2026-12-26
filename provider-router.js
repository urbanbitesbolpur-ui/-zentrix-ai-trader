/**
 * ZENTRIX AI Trading — Asset-Class Market-Data Provider Router
 *
 * Routes each instrument to its most reliable, legitimate, verified source:
 *   - Crypto spot (BTCUSD, ETHUSD): Binance Public Spot Market Data
 *     (`data-api.binance.vision`, CORS-enabled, zero API key, exchange volume,
 *     all 7 timeframes + live WebSocket klines). OKX (`www.okx.com`) supported
 *     as server-side secondary adapter.
 *   - Forex & Spot Metals (XAUUSD, XAGUSD, 28 FX pairs): OANDA v20 (when server
 *     credentials exist) or Twelve Data reference feed. Tokenized crypto gold
 *     (PAXGUSDT / XAUTUSDT) is NEVER silently substituted for spot XAUUSD.
 *   - US ETF proxies (QQQ, SPY, DIA): Twelve Data (explicitly labeled ETF proxy).
 *
 * Guarantees:
 *   - Zero API keys in frontend code
 *   - Zero silent mixing of different providers' candles
 *   - Explicit closed vs forming candle separation on every adapter
 */

export const BINANCE_VISION_REST = "https://data-api.binance.vision/api/v3";
export const BINANCE_VISION_WS = "wss://data-stream.binance.vision/ws";
export const OKX_PUBLIC_REST = "https://www.okx.com/api/v5/market";

/**
 * Explicit runtime wiring status of every adapter in this module.
 * Prevents documentation or UI from claiming an adapter is live when it is not.
 */
export const PROVIDER_ADAPTER_STATUS = Object.freeze({
  binance_vision: Object.freeze({
    live: true,
    role: "primary_crypto_browser_rest_and_ws",
    assetClasses: ["crypto"],
    corsBrowserDirect: true,
    requiresApiKey: false,
    quoteBasis: "USDT spot proxy",
  }),
  okx_public: Object.freeze({
    live: false,
    role: "unused_normalizer_adapter",
    assetClasses: ["crypto"],
    corsBrowserDirect: false,
    requiresApiKey: false,
    note: "normalizeOkxCandles() is implemented and unit-tested, but NOT wired into any live fetch path.",
  }),
});

export const BINANCE_TIMEFRAME_MAP = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
};

export const OKX_TIMEFRAME_MAP = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1H",
  "4h": "4H",
  "1d": "1Dutc",
};

export const TIMEFRAME_MS = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

const CRYPTO_MAPPINGS = {
  BTCUSD: {
    assetClass: "crypto",
    primaryProvider: "Binance",
    binanceSymbol: "BTCUSDT",
    okxSymbol: "BTC-USDT",
    twelveDataSymbol: "BTC/USD",
    note: "Binance public spot BTCUSDT (USDT-quoted; may differ slightly from USD spot).",
  },
  ETHUSD: {
    assetClass: "crypto",
    primaryProvider: "Binance",
    binanceSymbol: "ETHUSDT",
    okxSymbol: "ETH-USDT",
    twelveDataSymbol: "ETH/USD",
    note: "Binance public spot ETHUSDT (USDT-quoted; may differ slightly from USD spot).",
  },
};

const ETF_PROXIES = new Set(["QQQ", "SPY", "DIA"]);
const METALS = new Set(["XAUUSD", "XAGUSD"]);

/**
 * Resolve exact provider routing metadata for any supported internal symbol.
 */
export function resolveProviderRoute(internalSymbol) {
  const sym = String(internalSymbol || "").trim().toUpperCase();
  if (!sym) return null;

  if (CRYPTO_MAPPINGS[sym]) {
    const m = CRYPTO_MAPPINGS[sym];
    return {
      symbol: sym,
      assetClass: m.assetClass,
      primaryProvider: m.primaryProvider,
      browserDirectRest: true,
      browserDirectWs: true,
      volumeSupported: true,
      providerSymbols: {
        binance: m.binanceSymbol,
        okx: m.okxSymbol,
        twelvedata: m.twelveDataSymbol,
      },
      quoteBasis: "USDT spot proxy",
      note: m.note,
    };
  }

  if (ETF_PROXIES.has(sym)) {
    return {
      symbol: sym,
      assetClass: "etf_proxy",
      primaryProvider: "Twelve Data",
      browserDirectRest: false,
      browserDirectWs: false,
      volumeSupported: false,
      providerSymbols: { twelvedata: sym },
      quoteBasis: "US ETF proxy",
      note: "ETF proxy via backend Twelve Data feed (not futures/index CFD).",
    };
  }

  if (/^[A-Z]{6}$/.test(sym)) {
    const assetClass = METALS.has(sym) ? "metal" : "forex";
    return {
      symbol: sym,
      assetClass,
      primaryProvider: "OANDA v20 / Twelve Data",
      browserDirectRest: false,
      browserDirectWs: false,
      volumeSupported: false,
      providerSymbols: {
        oanda: `${sym.slice(0, 3)}_${sym.slice(3)}`,
        twelvedata: `${sym.slice(0, 3)}/${sym.slice(3)}`,
      },
      quoteBasis: "spot FX/metal reference",
      note: assetClass === "metal"
        ? "Spot metal via backend OANDA v20 or Twelve Data. Crypto gold tokens (PAXG/XAUT) are never silently substituted."
        : "Spot forex via backend OANDA v20 or Twelve Data.",
    };
  }

  return null;
}

/**
 * Normalize Binance /api/v3/klines response strictly into
 * { closedCandles, formingCandle, rejected }.
 * Binance kline format: [openTimeMs, open, high, low, close, volume, closeTimeMs, ...]
 */
export function normalizeBinanceKlines(rawKlines, timeframe = "1m", nowMs = Date.now()) {
  const closedCandles = [];
  let formingCandle = null;
  let rejected = 0;
  if (!Array.isArray(rawKlines)) return { closedCandles, formingCandle, rejected: 1 };

  const stepMs = TIMEFRAME_MS[timeframe] ?? 60_000;
  for (const k of rawKlines) {
    if (!Array.isArray(k) || k.length < 7) { rejected++; continue; }
    const openMs = Number(k[0]);
    const o = Number(k[1]);
    const h = Number(k[2]);
    const l = Number(k[3]);
    const c = Number(k[4]);
    const vol = Number(k[5]);
    const closeMs = Number(k[6]);
    if (![openMs, o, h, l, c].every(Number.isFinite) || o <= 0 || h < Math.max(o, c, l) || l > Math.min(o, c, h)) {
      rejected++;
      continue;
    }
    const isClosed = Number.isFinite(closeMs) ? closeMs <= nowMs : (openMs + stepMs) <= nowMs;
    const bar = {
      time: Math.floor(openMs / 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: Number.isFinite(vol) ? vol : null,
      closed: isClosed,
      observedAt: new Date(Number.isFinite(closeMs) ? closeMs : openMs + stepMs).toISOString(),
    };
    if (isClosed) closedCandles.push(bar);
    else formingCandle = { ...bar, partial: true };
  }

  closedCandles.sort((a, b) => a.time - b.time);
  const deduped = [];
  for (const b of closedCandles) {
    if (!deduped.length || deduped[deduped.length - 1].time !== b.time) deduped.push(b);
    else deduped[deduped.length - 1] = b;
  }
  return { closedCandles: deduped, formingCandle, rejected };
}

/**
 * Normalize OKX /api/v5/market/candles response strictly into
 * { closedCandles, formingCandle, rejected }.
 * OKX candle format: [tsMs, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
 * where confirm === "1" means closed, "0" means still forming.
 */
export function normalizeOkxCandles(payload, timeframe = "1m") {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null;
  if (!rows) return { closedCandles: [], formingCandle: null, rejected: 1 };

  const stepMs = TIMEFRAME_MS[timeframe] ?? 60_000;
  const closedCandles = [];
  let formingCandle = null;
  let rejected = 0;

  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 6) { rejected++; continue; }
    const openMs = Number(r[0]);
    const o = Number(r[1]);
    const h = Number(r[2]);
    const l = Number(r[3]);
    const c = Number(r[4]);
    const vol = Number(r[5]);
    const isClosed = String(r[8] ?? "") === "1";
    if (![openMs, o, h, l, c].every(Number.isFinite) || o <= 0 || h < Math.max(o, c, l) || l > Math.min(o, c, h)) {
      rejected++;
      continue;
    }
    const bar = {
      time: Math.floor(openMs / 1000),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: Number.isFinite(vol) ? vol : null,
      closed: isClosed,
      observedAt: new Date(openMs + stepMs).toISOString(),
    };
    if (isClosed) closedCandles.push(bar);
    else formingCandle = { ...bar, partial: true };
  }

  closedCandles.sort((a, b) => a.time - b.time);
  return { closedCandles, formingCandle, rejected };
}

/**
 * Fetch crypto historical + forming candles directly from Binance public Vision API
 * (CORS-enabled, zero API key required).
 */
export async function fetchBinanceCandles(internalSymbol, timeframe = "15m", limit = 300) {
  const route = resolveProviderRoute(internalSymbol);
  const binSym = route?.providerSymbols?.binance;
  const interval = BINANCE_TIMEFRAME_MAP[timeframe];
  if (!binSym || !interval) {
    return { ok: false, provider: "Binance", error: `Binance public spot does not support ${internalSymbol} ${timeframe}.` };
  }
  const safeLimit = Math.max(20, Math.min(1000, Number(limit) || 300));
  const url = `${BINANCE_VISION_REST}/klines?symbol=${encodeURIComponent(binSym)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    return { ok: false, provider: "Binance", error: `Binance HTTP ${res.status}` };
  }
  const raw = await res.json();
  const normalized = normalizeBinanceKlines(raw, timeframe);
  return {
    ok: normalized.closedCandles.length > 0,
    provider: "Binance",
    providerSymbol: binSym,
    quoteBasis: route.quoteBasis,
    note: route.note,
    ...normalized,
  };
}

/**
 * Build public Binance Vision WebSocket URL for real-time crypto klines.
 */
export function buildBinanceKlineStreamUrl(internalSymbol, timeframe = "1m") {
  const route = resolveProviderRoute(internalSymbol);
  const binSym = route?.providerSymbols?.binance;
  const interval = BINANCE_TIMEFRAME_MAP[timeframe];
  if (!binSym || !interval) return null;
  return `${BINANCE_VISION_WS}/${binSym.toLowerCase()}@kline_${interval}`;
}
