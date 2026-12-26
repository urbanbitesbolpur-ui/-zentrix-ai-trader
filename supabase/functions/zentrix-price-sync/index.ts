import { createClient } from "npm:@supabase/supabase-js@2";
import {
  normalizeFastForexOhlc,
  aggregateFastForexCandles,
  fastForexFetchPlan,
} from "./fastforex-adapter.js";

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
  "XAGUSD": "XAG/USD"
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

function parseProviderTime(value: unknown): number {
  if (typeof value === "number" || /^\d{10,13}$/.test(String(value ?? ""))) {
    const n = Number(value);
    return n < 1e12 ? n * 1000 : n;
  }
  return Date.parse(String(value ?? ""));
}

async function fetchFastForexSeries(
  symbol: string,
  timeframe: "1m" | "1h" | "1d",
  interval: "PT1M" | "PT1H" | "P1D",
  count: number,
  apiKey: string,
): Promise<any[]> {
  const isMetal = symbol.startsWith("XAU") || symbol.startsWith("XAG");
  const endpoint = isMetal
    ? "https://api.fastforex.io/metals/ohlc/time-series"
    : "https://api.fastforex.io/fx/ohlc/time-series";
  const collected: any[] = [];
  let endMs = Date.now();
  const maxCalls = Math.ceil(count / 100) + 1;
  for (let call = 0; call < maxCalls && collected.length < count; call++) {
    const remaining = count - collected.length;
    const params = new URLSearchParams({
      [isMetal ? "instrument" : "pair"]: symbol,
      interval,
      limit: String(Math.min(100, remaining)),
      dtmfmt: "ISO",
      end: new Date(endMs).toISOString(),
    });
    const response = await fetch(endpoint + "?" + params.toString(), {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    const responseBody = await response.text();
    let payload: any = null;
    try { payload = JSON.parse(responseBody); } catch { /* retain a safe text diagnostic below */ }
    if (!response.ok || !Array.isArray(payload?.results)) {
      const reason = response.status === 401 ? "API key rejected; check FASTFOREX_API_KEY"
        : response.status === 403 ? "this account plan does not include the requested OHLC endpoint; FX minute/hour candles and metals history require Premium after the 7-day full-access trial"
        : response.status === 429 ? "request limit reached; check FastForex usage and retry later"
        : response.status === 400 ? "request rejected by provider"
        : "provider request failed";
      const providerDetail = payload?.error?.message ?? payload?.error ?? payload?.message ?? payload?.detail ?? responseBody;
      const safeDetail = String(providerDetail || "No provider error detail returned.")
        .replace(/api_key=([^&\\s]+)/gi, "api_key=[redacted]")
        .replace(/(X-API-Key\\s*[:=]\\s*)[^,\\s]+/gi, "$1[redacted]")
        .slice(0, 220);
      throw new Error("fastFOREX " + reason + " (HTTP " + response.status + ", " + symbol + " " + interval + "): " + safeDetail);
    }
    const rawRows = payload.results;
    if (!rawRows.length) break;
    const normalized = normalizeFastForexOhlc(payload, timeframe).candles;
    collected.push(...normalized);
    const timestamps = rawRows.map((row: any) => parseProviderTime(row?.dtm ?? row?.tsp)).filter(Number.isFinite);
    if (!timestamps.length) break;
    const oldest = Math.min(...timestamps);
    if (oldest >= endMs) break;
    endMs = oldest - 1;
    if (rawRows.length < Math.min(100, remaining)) break;
  }
  const unique = new Map<number, any>();
  for (const row of collected) unique.set(row.openTime, row);
  return [...unique.values()].sort((a, b) => a.openTime - b.openTime).slice(-count);
}

function fastForexRowsForTimeframe(
  timeframe: string,
  bases: { minute: any[]; hour: any[]; day: any[] },
): any[] {
  if (timeframe === "1m") return bases.minute;
  if (timeframe === "1h") return bases.hour;
  if (timeframe === "1d") return bases.day;
  if (["5m", "15m", "30m"].includes(timeframe)) return aggregateFastForexCandles(bases.minute, timeframe);
  if (timeframe === "4h") return aggregateFastForexCandles(bases.hour, timeframe);
  return [];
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

    const oandaToken = String(Deno.env.get("OANDA_API_TOKEN") ?? "").trim();
    const oandaBase = String(Deno.env.get("OANDA_API_BASE_URL") ?? "https://api-fxtrade.oanda.com").replace(/\/$/, "");
    const isFxOrMetal = /^[A-Z]{6}$/.test(symbol) && Boolean(providerSymbol);
    // Explicit migration choice: FastFOREX is authoritative for FX and spot metals.
    const useOanda = false;
    const providerName = useOanda ? "OANDA v20" : "fastFOREX";
    let apiKey: string | null = null;
    let oandaAccountId: string | null = null;
    if (useOanda) {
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
      apiKey = String(Deno.env.get("FASTFOREX_API_KEY") ?? "").trim();
      if (!apiKey) return reply({ error: "fastFOREX price feed is not configured. Add FASTFOREX_API_KEY to Edge Function Secrets." }, 503);
    }

    const { data: source, error: sourceError } = await admin.from("data_sources")
      .select("id,status,last_error_at,last_error_summary,last_success_at")
      .eq("provider", providerName).eq("data_category", "price").single();
    if (sourceError || !source) throw new Error(providerName + " source record not found");

    const nowMs = Date.now();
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
        provider: useOanda ? "OANDA" : "fastFOREX",
        note: "Fresh, valid, closed candles already exist for this exact market and requested timeframe set."
      });
    }
    const staleFrames = selectedFrames.filter(frame => !cacheChecks.find(check => check.timeframe === frame.timeframe)?.fresh);

    const stored: Record<string, number> = {};
    let oneMinuteRows: any[] = [];
    try {
      const bases = { minute: [] as any[], hour: [] as any[], day: [] as any[] };
      if (!useOanda) {
        const plan = fastForexFetchPlan(staleFrames.map(frame => frame.timeframe));
        const [minute, hour, day] = await Promise.all([
          plan.minute ? fetchFastForexSeries(symbol, "1m", "PT1M", plan.minute, apiKey!) : Promise.resolve([]),
          plan.hour ? fetchFastForexSeries(symbol, "1h", "PT1H", plan.hour, apiKey!) : Promise.resolve([]),
          plan.day ? fetchFastForexSeries(symbol, "1d", "P1D", plan.day, apiKey!) : Promise.resolve([]),
        ]);
        bases.minute = minute;
        bases.hour = hour;
        bases.day = day;
      }
      const settled = await Promise.allSettled(staleFrames.map(async (f) => {
        let normalized: Array<{ openTime: number; closeTime: number; o: number; h: number; l: number; c: number; volume?: number; timezone?: string }> = [];
        if (useOanda) {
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
          normalized = fastForexRowsForTimeframe(f.timeframe, bases);
          if (normalized.length < 60) {
            throw new Error("fastFOREX returned only " + normalized.length + " complete " + f.timeframe + " candles; at least 60 are required.");
          }
        }
        const rows = normalized.map((row) => ({
          instrument_symbol: symbol, source_id: source.id, timeframe: f.timeframe,
          observed_at: new Date(row.closeTime).toISOString(), received_at: new Date().toISOString(),
          open_price: row.o, high_price: row.h, low_price: row.l, close_price: row.c, last_price: row.c,
          tick_volume: row.volume ?? null,
          is_delayed: false, quality_status: "valid",
          raw_metadata: {
            provider_name: useOanda ? "OANDA" : "fastFOREX",
            provider_symbol: useOanda ? symbol.slice(0, 3) + "_" + symbol.slice(3) : symbol,
            provider_timezone: row.timezone || "UTC",
            candle_open: new Date(row.openTime).toISOString(), closed_candle: true,
            ...(useOanda ? { daily_alignment: "17:00 America/New_York", price_component: "mid" } : { price_component: "bid" }),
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
              raw_metadata: { provider_name: useOanda ? "OANDA" : "fastFOREX", provider_symbol: useOanda ? symbol.slice(0, 3) + "_" + symbol.slice(3) : symbol, derived_from: providerName + " 1m closed candles", candle_open: new Date(bucket).toISOString(), closed_candle: true, constituent_count: expectedCount },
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
      await admin.from("data_sources").update({
        status: "error", last_error_at: new Date().toISOString(), last_error_summary: String(inner).slice(0, 300),
      }).eq("id", source.id);
      throw inner;
    }

    const sourceUpdate: Record<string, unknown> = {
      status: "connected", last_success_at: new Date().toISOString(), last_error_at: null, last_error_summary: null,
    };
    if (useOanda) sourceUpdate.access_mode = "broker_terminal";
    await admin.from("data_sources").update(sourceUpdate).eq("id", source.id);

    return reply({ ok: true, provider: useOanda ? "OANDA" : "fastFOREX", symbol, timeframe: requestedTimeframe ?? null, timeframes: selectedFrames.map(f => f.timeframe), closed_candles_stored: stored, note: useOanda ? "OANDA midpoint candles aligned to OANDA instrument times; not executable bid/ask." : "fastFOREX OHLC candles are BID reference prices, not broker execution prices." });
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error).slice(0, 300);
    console.error("Zentrix price sync failed", detail);
    return reply({ error: "Price sync failed", detail }, 502);
  }
});
