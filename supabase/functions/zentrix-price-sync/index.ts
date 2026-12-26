import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-zentrix-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const symbols: Record<string, string> = {
  "EURUSD": "EUR/USD",
  "GBPUSD": "GBP/USD",
  "USDJPY": "USD/JPY",
  "USDCHF": "USD/CHF",
  "USDCAD": "USD/CAD",
  "AUDUSD": "AUD/USD",
  "NZDUSD": "NZD/USD",
  "EURJPY": "EUR/JPY",
  "GBPJPY": "GBP/JPY",
  "EURGBP": "EUR/GBP",
  "EURCHF": "EUR/CHF",
  "EURCAD": "EUR/CAD",
  "EURAUD": "EUR/AUD",
  "EURNZD": "EUR/NZD",
  "GBPCHF": "GBP/CHF",
  "GBPCAD": "GBP/CAD",
  "GBPAUD": "GBP/AUD",
  "GBPNZD": "GBP/NZD",
  "AUDJPY": "AUD/JPY",
  "AUDCAD": "AUD/CAD",
  "AUDCHF": "AUD/CHF",
  "AUDNZD": "AUD/NZD",
  "NZDJPY": "NZD/JPY",
  "NZDCAD": "NZD/CAD",
  "NZDCHF": "NZD/CHF",
  "CADJPY": "CAD/JPY",
  "CADCHF": "CAD/CHF",
  "CHFJPY": "CHF/JPY",
  "XAUUSD": "XAU/USD",
  "XAGUSD": "XAG/USD",
  "BTCUSD": "BTC/USD",
  "ETHUSD": "ETH/USD",
  "QQQ": "QQQ",
  "SPY": "SPY",
  "DIA": "DIA"
};
const frames = [
  { interval: "1min", timeframe: "1m", ms: 60_000, size: 350 },
  { interval: "5min", timeframe: "5m", ms: 300_000, size: 250 },
  { interval: "15min", timeframe: "15m", ms: 900_000, size: 250 },
  { interval: "30min", timeframe: "30m", ms: 1_800_000, size: 250 },
  { interval: "1h", timeframe: "1h", ms: 3_600_000, size: 200 },
  { interval: "4h", timeframe: "4h", ms: 14_400_000, size: 200 },
  { interval: "1day", timeframe: "1d", ms: 86_400_000, size: 200 },
];
const candleFreshnessMs: Record<string, number> = {
  "1m": 180_000, "5m": 420_000, "15m": 1_020_000,
  "30m": 1_920_000, "1h": 3_720_000, "4h": 15_000_000,
  "1d": 259_200_000,
};

// Raised when our own credit limiter says no. It is not a provider failure.
class CreditLimit extends Error {
  constructor(public retryAfter: number) { super("Twelve Data credit limit reached"); }
}

async function reserveCredit(admin: any, deadline: number) {
  while (true) {
    const { data: wait, error } = await admin.rpc("reserve_twelve_data_credit");
    if (error || typeof wait !== "number") throw new Error("Credit limiter unavailable");
    if (wait === 0) return;
    if (wait < 0 || Date.now() + wait * 1000 > deadline) throw new CreditLimit(wait);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}


function localDateTimeToUtc(value: string, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!match) return NaN;
  const [, y, mo, d, h = "00", mi = "00", sec = "00"] = match;
  const wallClock = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec));
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant))
      .filter(part => part.type !== "literal").map(part => [part.type, part.value]));
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second)) - instant;
  };
  let utc = wallClock - offsetAt(wallClock);
  utc = wallClock - offsetAt(utc);
  return utc;
}
function nextLocalCalendarDay(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!match) throw new Error("Provider returned an unsupported daily candle timestamp");
  const [, y, mo, d, h = "00", mi = "00", sec = "00"] = match;
  const next = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d) + 1, Number(h), Number(mi), Number(sec)));
  return next.toISOString().slice(0, 10) + " " + next.toISOString().slice(11, 19);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const authHeader = req.headers.get("Authorization");
  const cronToken = req.headers.get("x-zentrix-cron-token");

  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const publishable = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default;
    const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;
    if (!url || !publishable || !secret) return reply({ error: "Supabase server configuration is incomplete" }, 503);
    const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: cronAuth } = await admin.from("zentrix_cron_auth").select("secret").eq("id", 1).maybeSingle();
    const isCron = Boolean(cronToken && cronAuth?.secret && cronToken === cronAuth.secret);
    if (!isCron) {
      if (!authHeader?.startsWith("Bearer ")) return reply({ error: "Authentication required" }, 401);
      const userClient = createClient(url, publishable, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: userData, error: userError } = await userClient.auth.getUser();
      if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").eq("user_id", userData.user.id).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "This Zentrix workspace is private to its owner.", code: "PRIVATE_WORKSPACE" }, 403);
    } else {
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "Private owner configuration is missing." }, 503);
    }

    const body = await req.json();
    const symbol = String(body?.symbol ?? "").trim().toUpperCase();
    const providerSymbol = symbols[symbol];
    if (!providerSymbol) return reply({ error: "Symbol not supported yet", supported: Object.keys(symbols) }, 400);
    const requestedTimeframe = body?.timeframe ? String(body.timeframe) : null;
    const requestedTimeframes = Array.isArray(body?.timeframes)
      ? [...new Set(body.timeframes.map((value: unknown) => String(value)))]
      : null;
    const unsupportedTimeframes = requestedTimeframes?.filter(tf => !frames.some(f => f.timeframe === tf)) ?? [];
    if (requestedTimeframes && (requestedTimeframes.length === 0 || requestedTimeframes.length > frames.length || unsupportedTimeframes.length)) {
      return reply({ error: "Invalid timeframe batch", unsupported_timeframes: unsupportedTimeframes, supported_timeframes: frames.map(f => f.timeframe) }, 400);
    }
    const selectedFrames = isCron
      ? frames.filter(f => f.timeframe === "1m")
      : requestedTimeframes
        ? frames.filter(f => requestedTimeframes.includes(f.timeframe))
        : requestedTimeframe
          ? frames.filter(f => f.timeframe === requestedTimeframe)
          : frames.filter(f => ["1m","5m","1h"].includes(f.timeframe));
    if (requestedTimeframe && selectedFrames.length === 0) return reply({ error: "Timeframe not supported", supported_timeframes: frames.map(f => f.timeframe) }, 400);

    const fastForexToken = String(Deno.env.get("FASTFOREX_API_KEY") ?? "").trim();
    const oandaToken = String(Deno.env.get("OANDA_API_TOKEN") ?? "").trim();
    const oandaBase = String(Deno.env.get("OANDA_API_BASE_URL") ?? "https://api-fxtrade.oanda.com").replace(/\/$/, "");
    const isFxOrMetal = /^[A-Z]{6}$/.test(symbol) && !["BTCUSD", "ETHUSD"].includes(symbol);
    // fastFOREX is the explicitly selected primary XAUUSD reference feed.
    const useFastForex = symbol === "XAUUSD";
    if (useFastForex && !fastForexToken) return reply({ error: "FASTFOREX_API_KEY_MISSING", note: "XAUUSD is configured to use fastFOREX only; no alternate provider will be substituted." }, 503);
    const useOanda = !useFastForex && Boolean(oandaToken) && isFxOrMetal;
    const providerName = useFastForex ? "fastFOREX" : useOanda ? "OANDA v20" : "Twelve Data";
    let apiKey: string | null = null;
    let oandaAccountId: string | null = null;
    if (useFastForex) {
      // The fastFOREX token remains server-side and is sent in the recommended header.
    } else if (useOanda) {
      const accountResponse = await fetch(oandaBase + "/v3/accounts", {
        headers: { Authorization: "Bearer " + oandaToken, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      const accountPayload = await accountResponse.json();
      if (!accountResponse.ok || !Array.isArray(accountPayload.accounts) || !accountPayload.accounts.length) {
        throw new Error("OANDA account authorization failed (" + accountResponse.status + "). Check OANDA_API_TOKEN and OANDA_API_BASE_URL.");
      }
      oandaAccountId = String(Deno.env.get("OANDA_ACCOUNT_ID") ?? accountPayload.accounts[0]?.id ?? "").trim();
      if (!oandaAccountId || !accountPayload.accounts.some((account: any) => String(account.id) === oandaAccountId)) {
        throw new Error("OANDA_ACCOUNT_ID does not match an account authorized by this token.");
      }
    } else {
      const { data, error } = await admin.rpc("get_twelve_data_key");
      if (error || !data) return reply({ error: "Twelve Data price feed is not configured" }, 503);
      apiKey = String(data);
    }

    const { data: source, error: sourceError } = await admin.from("data_sources")
      .select("id,status,last_error_at,last_error_summary,last_success_at")
      .eq("provider", providerName).eq("data_category", "price").single();
    if (sourceError || !source) throw new Error(providerName + " source record not found");

    // Shared cooldown protects the provider allowance across tabs and devices.
    const nowMs = Date.now();
    const lastErrorMs = source.last_error_at ? Date.parse(source.last_error_at) : 0;
    const recentRateLimit = !useOanda && !useFastForex && /credits for the current minute|rate.?limit|too many requests/i.test(String(source.last_error_summary ?? ""));
    if (recentRateLimit && Number.isFinite(lastErrorMs) && nowMs - lastErrorMs < 180_000) {
      const retryAfter = Math.max(1, Math.ceil((180_000 - (nowMs - lastErrorMs)) / 1000));
      return reply({ ok: false, error: "Twelve Data rate limit cooldown", retry_after_seconds: retryAfter, note: "No provider request was sent. Existing candles are unchanged." }, 429);
    }
    // Cache per symbol AND timeframe. Provider-wide last_success_at is not enough:
    // another symbol may have refreshed the provider record without refreshing this market.
    const cacheChecks = await Promise.all(selectedFrames.map(async (frame) => {
      const { data: latestStored, error: latestError } = await admin.from("market_data")
        .select("observed_at,quality_status,is_delayed,raw_metadata")
        .eq("source_id", source.id).eq("instrument_symbol", symbol).eq("timeframe", frame.timeframe)
        .order("observed_at", { ascending: false }).limit(1).maybeSingle();
      if (latestError) throw new Error("Could not validate cached " + frame.timeframe + " candle: " + latestError.message);
      const candleAge = latestStored?.observed_at ? nowMs - Date.parse(latestStored.observed_at) : Infinity;
      const fresh = Boolean(latestStored && latestStored.quality_status === "valid" &&
        !latestStored.is_delayed && latestStored.raw_metadata?.closed_candle === true &&
        Number.isFinite(candleAge) && candleAge >= 0 &&
        candleAge <= (candleFreshnessMs[frame.timeframe] ?? frame.ms));
      return { timeframe: frame.timeframe, fresh };
    }));
    if (cacheChecks.every(check => check.fresh)) {
      return reply({
        ok: true, cached: true, symbol, timeframe: requestedTimeframe ?? null,
        timeframes: selectedFrames.map(f => f.timeframe),
        note: "Fresh, valid, closed candles already exist for this exact market and requested timeframe set."
      });
    }

    const stored: Record<string, number> = {};
    let oneMinuteRows: any[] = [];
    // The scheduled scan has a short timeout, so it waits less than a person does.
    const creditDeadline = Date.now() + (isCron ? 10_000 : 65_000);
    try {
      const settled = await Promise.allSettled(selectedFrames.map(async (f) => {
        let normalized: Array<{ openTime: number; closeTime: number; o: number; h: number; l: number; c: number; volume?: number; timezone?: string }> = [];
        if (useFastForex) {
          // Metals OHLC is BID-based. Native intervals are 1m, 1h and 1d.
          // 5m/15m/30m/4h are aggregated only from complete, contiguous source candles.
          const baseTimeframe = ["5m", "15m", "30m"].includes(f.timeframe) ? "1m" : f.timeframe === "4h" ? "1h" : f.timeframe;
          const baseMs = baseTimeframe === "1m" ? 60_000 : baseTimeframe === "1h" ? 3_600_000 : 86_400_000;
          const interval = baseTimeframe === "1m" ? "PT1M" : baseTimeframe === "1h" ? "PT1H" : "P1D";
          // The API caps each response at 100 bars. Page backwards when a derived
          // timeframe needs more constituents; stop if the provider returns no progress.
          const targetBaseRows = baseTimeframe === "1m"
            ? (f.timeframe === "1m" ? 100 : f.timeframe === "5m" ? 250 : f.timeframe === "15m" ? 450 : 900)
            : baseTimeframe === "1h" ? 100 : 100;
          const pageCount = Math.min(9, Math.ceil(targetBaseRows / 100));
          const rawCandles: any[] = [];
          let pageEnd: string | null = null;
          let previousOldest = Infinity;
          for (let page = 0; page < pageCount; page++) {
            const q = new URLSearchParams({ instrument: "XAUUSD", interval, limit: "100", dtmfmt: "ISO" });
            if (pageEnd) q.set("end", pageEnd);
            const res = await fetch("https://api.fastforex.io/metals/ohlc/time-series?" + q, {
              headers: { "X-API-Key": fastForexToken, Accept: "application/json" },
              signal: AbortSignal.timeout(12000),
            });
            const payload = await res.json();
            if (payload.instrument && payload.instrument !== "XAUUSD") {
              throw new Error("fastFOREX returned an unexpected instrument: " + String(payload.instrument));
            }
            if (!res.ok || !Array.isArray(payload.results)) {
              throw new Error("fastFOREX XAUUSD " + f.timeframe + " error (" + res.status + "): " + String(payload.message ?? payload.error ?? "No OHLC results").slice(0, 180));
            }
            if (!payload.results.length) break;
            rawCandles.push(...payload.results);
            const times = payload.results.map((row: any) => typeof row.dtm === "number"
              ? (row.dtm > 1e12 ? row.dtm : row.dtm * 1000) : Date.parse(String(row.dtm ?? "")))
              .filter((value: number) => Number.isFinite(value));
            const oldest = times.length ? Math.min(...times) : NaN;
            if (!Number.isFinite(oldest) || oldest >= previousOldest || payload.results.length < 100) break;
            previousOldest = oldest;
            pageEnd = new Date(oldest - 1).toISOString();
            if (rawCandles.length >= targetBaseRows) break;
          }
          const uniqueCandles = new Map<number, any>();
          for (const candle of rawCandles) {
            const stamp = typeof candle.dtm === "number" ? (candle.dtm > 1e12 ? candle.dtm : candle.dtm * 1000) : Date.parse(String(candle.dtm ?? ""));
            if (Number.isFinite(stamp)) uniqueCandles.set(stamp, candle);
          }
          const baseRows = [...uniqueCandles.entries()].flatMap(([openTime, candle]) => {
            const o = Number(candle.open ?? candle.o), h = Number(candle.high ?? candle.h), l = Number(candle.low ?? candle.l), close = Number(candle.close ?? candle.c);
            const closeTime = openTime + baseMs;
            const valid = [openTime, closeTime, o, h, l, close].every(Number.isFinite) && h >= Math.max(o, close, l) && l <= Math.min(o, close, h) && closeTime <= Date.now();
            return valid ? [{ openTime, closeTime, o, h, l, c: close, timezone: "UTC · fastFOREX BID OHLC" }] : [];
          }).sort((a, b) => a.openTime - b.openTime);
          if (!baseRows.length) {
            throw new Error("fastFOREX returned no valid, completed XAUUSD BID candles for " + f.timeframe + ". Existing stored candles were left unchanged.");
          }
          if (baseTimeframe === f.timeframe) {
            normalized = baseRows;
          } else {
            const targetMs = f.ms, expected = Math.round(targetMs / baseMs), groups = new Map<number, any[]>();
            for (const row of baseRows) {
              const bucket = Math.floor(row.openTime / targetMs) * targetMs;
              const group = groups.get(bucket) ?? [];
              group.push(row); groups.set(bucket, group);
            }
            normalized = [...groups.entries()].flatMap(([bucket, group]) => {
              group.sort((a, b) => a.openTime - b.openTime);
              if (group.length !== expected || group.some((row, i) => row.openTime !== bucket + i * baseMs)) return [];
              const closeTime = bucket + targetMs;
              if (closeTime > Date.now()) return [];
              return [{ openTime: bucket, closeTime, o: group[0].o, h: Math.max(...group.map(x => x.h)),
                l: Math.min(...group.map(x => x.l)), c: group[group.length - 1].c,
                timezone: "UTC · fastFOREX BID OHLC aggregated from " + baseTimeframe }];
            });
          }
        } else if (useOanda) {
          const instrument = symbol.slice(0, 3) + "_" + symbol.slice(3);
          const granularity: Record<string, string> = { "1m": "M1", "5m": "M5", "15m": "M15", "30m": "M30", "1h": "H1", "4h": "H4", "1d": "D" };
          const q = new URLSearchParams({
            granularity: granularity[f.timeframe], count: String(f.size + 1), price: "M", smooth: "false",
            dailyAlignment: "17", alignmentTimezone: "America/New_York",
          });
          const endpoint = oandaBase + "/v3/accounts/" + encodeURIComponent(String(oandaAccountId)) +
            "/instruments/" + encodeURIComponent(instrument) + "/candles?" + q;
          const res = await fetch(endpoint, {
            headers: { Authorization: "Bearer " + oandaToken, Accept: "application/json" },
            signal: AbortSignal.timeout(12000),
          });
          const payload = await res.json();
          if (!res.ok || !Array.isArray(payload.candles)) {
            throw new Error("OANDA " + instrument + " " + f.timeframe + " error (" + res.status + "): " + String(payload.errorMessage ?? "No candle array").slice(0, 180));
          }
          normalized = payload.candles.filter((candle: any) => candle.complete === true && candle.mid).map((candle: any) => {
            const openTime = Date.parse(candle.time);
            const closeTime = openTime + f.ms;
            const o = Number(candle.mid.o), h = Number(candle.mid.h), l = Number(candle.mid.l), c = Number(candle.mid.c);
            if (![openTime, closeTime, o, h, l, c].every(Number.isFinite) || h < Math.max(o, c, l) || l > Math.min(o, c, h)) return null;
            return { openTime, closeTime, o, h, l, c, volume: Number(candle.volume) || 0, timezone: "UTC · OANDA daily alignment 17:00 America/New_York" };
          }).filter((row: any) => row && row.closeTime <= Date.now());
        } else {
          const q = new URLSearchParams({
            symbol: providerSymbol, interval: f.interval, outputsize: String(f.size + 1), timezone: "UTC", apikey: String(apiKey),
          });
          await reserveCredit(admin, creditDeadline);
          const res = await fetch(`https://api.twelvedata.com/time_series?${q}`, { signal: AbortSignal.timeout(12000) });
          const payload = await res.json();
          if (!res.ok || payload.status === "error" || !Array.isArray(payload.values)) {
            throw new Error(`Provider error (${f.timeframe}): ${String(payload.message ?? res.status).slice(0, 200)}`);
          }
          const now = Date.now();
          const exchangeTimezone = String(payload.meta?.exchange_timezone ?? payload.meta?.timezone ?? "");
          const isUsEtfProxy = ["QQQ", "SPY", "DIA"].includes(symbol);
          normalized = payload.values.map((v: Record<string, string>) => {
            const openTime = f.timeframe === "1d" && isUsEtfProxy
              ? (exchangeTimezone ? localDateTimeToUtc(v.datetime, exchangeTimezone) : NaN)
              : Date.parse(v.datetime.replace(" ", "T") + "Z");
            const closeTime = f.timeframe === "1d" && isUsEtfProxy
              ? (exchangeTimezone ? localDateTimeToUtc(nextLocalCalendarDay(v.datetime), exchangeTimezone) : NaN)
              : openTime + f.ms;
            const o = Number(v.open), h = Number(v.high), l = Number(v.low), c = Number(v.close);
            const ok = [openTime, closeTime, o, h, l, c].every(Number.isFinite) && h >= Math.max(o, c, l) && l <= Math.min(o, c, h);
            return { ok, closeTime, openTime, o, h, l, c, timezone: exchangeTimezone || "UTC" };
          }).filter((row: any) => row.ok && row.closeTime <= now);
        }
        const rows = normalized.map((row) => ({
          instrument_symbol: symbol, source_id: source.id, timeframe: f.timeframe,
          observed_at: new Date(row.closeTime).toISOString(), received_at: new Date().toISOString(),
          open_price: row.o, high_price: row.h, low_price: row.l, close_price: row.c, last_price: row.c,
          tick_volume: row.volume ?? null,
          is_delayed: false, quality_status: "valid",
          raw_metadata: {
            provider_name: useFastForex ? "fastFOREX" : useOanda ? "OANDA" : "Twelve Data",
            provider_symbol: useFastForex ? "XAUUSD" : useOanda ? symbol.slice(0, 3) + "_" + symbol.slice(3) : providerSymbol,
            provider_timezone: row.timezone || "UTC",
            candle_open: new Date(row.openTime).toISOString(), closed_candle: true,
            ...(useFastForex ? { price_component: "bid", source_instrument: "XAUUSD", aggregation_timezone: "UTC" } : {}),
            ...(useOanda ? { daily_alignment: "17:00 America/New_York", price_component: "mid" } : {}),
          },
        }));
        const { error } = await admin.from("market_data")
          .upsert(rows, { onConflict: "source_id,instrument_symbol,timeframe,observed_at" });
        if (error) throw new Error(`Database write failed: ${error.message}`);
        stored[f.timeframe] = rows.length;
        if (f.timeframe === "1m") oneMinuteRows = rows;
      }));
      const failed = settled.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      if (isCron && oneMinuteRows.length) {
        const aggregate = (timeframe: "5m" | "1h", intervalMs: number, expectedCount: number) => {
          const groups = new Map<number, any[]>();
          for (const row of oneMinuteRows) {
            const openMs = Date.parse(row.raw_metadata?.candle_open ?? "");
            if (!Number.isFinite(openMs)) continue;
            const bucket = Math.floor(openMs / intervalMs) * intervalMs;
            if (bucket + intervalMs > Date.now()) continue;
            const group = groups.get(bucket) ?? [];
            group.push({ ...row, openMs });
            groups.set(bucket, group);
          }
          return [...groups.entries()].flatMap(([bucket, group]) => {
            group.sort((a, b) => a.openMs - b.openMs);
            if (group.length !== expectedCount) return [];
            return [{
              instrument_symbol: symbol, source_id: source.id, timeframe,
              observed_at: new Date(bucket + intervalMs).toISOString(), received_at: new Date().toISOString(),
              open_price: group[0].open_price,
              high_price: Math.max(...group.map(x => Number(x.high_price))),
              low_price: Math.min(...group.map(x => Number(x.low_price))),
              close_price: group[group.length - 1].close_price,
              last_price: group[group.length - 1].close_price,
              is_delayed: false, quality_status: "valid",
              raw_metadata: { provider_name: useOanda ? "OANDA" : "Twelve Data", provider_symbol: useOanda ? symbol.slice(0, 3) + "_" + symbol.slice(3) : providerSymbol, derived_from: providerName + " 1m closed candles", candle_open: new Date(bucket).toISOString(), closed_candle: true, constituent_count: expectedCount },
            }];
          });
        };
        const derived5m = aggregate("5m", 300_000, 5);
        const derived1h = aggregate("1h", 3_600_000, 60);
        for (const [timeframe, rows] of [["5m", derived5m], ["1h", derived1h]] as const) {
          if (!rows.length) continue;
          const { error } = await admin.from("market_data").upsert(rows, { onConflict: "source_id,instrument_symbol,timeframe,observed_at" });
          if (error) throw new Error(`Derived ${timeframe} candle write failed: ${error.message}`);
          stored[timeframe + "_derived"] = rows.length;
        }
      }
    } catch (inner) {
      if (inner instanceof CreditLimit) throw inner;
      await admin.from("data_sources").update({
        status: "error", last_error_at: new Date().toISOString(), last_error_summary: String(inner).slice(0, 300),
      }).eq("id", source.id);
      throw inner;
    }

    await admin.from("data_sources").update({
      status: "connected", access_mode: useOanda ? "broker_terminal" : "free", last_success_at: new Date().toISOString(), last_error_at: null, last_error_summary: null,
    }).eq("id", source.id);

    return reply({ ok: true, provider: useFastForex ? "fastFOREX" : useOanda ? "OANDA" : "Twelve Data", symbol, timeframe: requestedTimeframe ?? null, timeframes: selectedFrames.map(f => f.timeframe), closed_candles_stored: stored, note: useFastForex ? "fastFOREX XAUUSD BID-based OHLC candles. Aggregated intervals use only complete contiguous source candles; this is a reference feed, not a broker execution quote." : useOanda ? "OANDA midpoint candles aligned to OANDA instrument times; not executable bid/ask." : "Twelve Data reference prices, not your broker's bid, ask or spread." });
  } catch (error) {
    if (error instanceof CreditLimit) {
      const daily = error.retryAfter < 0;
      return reply({ ok: false, error: daily ? "Today's free Twelve Data allowance is used up" : "Free data limit reached, try again shortly", retry_after_seconds: daily ? null : error.retryAfter, note: "No extra provider request was sent." }, 429);
    }
    console.error("Zentrix price sync failed", error);
    return reply({ error: "Price sync failed" }, 502);
  }
});
