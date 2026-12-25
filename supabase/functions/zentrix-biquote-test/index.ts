import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function getJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(7000), headers: { "Accept": "application/json" } });
  let data: any = null;
  try { data = await response.json(); } catch { data = null; }
  return { http_status: response.status, ok: response.ok, data };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return reply({ error: "Authentication required" }, 401);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    if (!supabaseUrl || !keys.default) return reply({ error: "Supabase authentication configuration unavailable" }, 503);
    const userClient = createClient(supabaseUrl, keys.default, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);

    // This diagnostic is intended for the ZENTRIX owner only.
    const secrets = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    if (!secrets.default) return reply({ error: "Authorization configuration unavailable" }, 503);
    const admin = createClient(supabaseUrl, secrets.default, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: ownerAccess, error: ownerError } = await admin
      .from("zentrix_owner_access").select("user_id")
      .eq("user_id", userData.user.id).maybeSingle();
    if (ownerError) {
      console.error("BiQuote owner authorization lookup failed", ownerError);
      return reply({ error: "Authorization could not be verified" }, 503);
    }
    if (!ownerAccess) return reply({ error: "This account is not authorized to use this diagnostic" }, 403);

    const base = "https://biquote.io";
    const [health, strictTick, staleTick, candles] = await Promise.all([
      getJson(base + "/health"),
      getJson(base + "/api/XAUUSD?allowStale=false"),
      getJson(base + "/api/XAUUSD?allowStale=true"),
      getJson(base + "/api/XAUUSD/ohlc?interval=1m&limit=3"),
    ]);
    const tick = strictTick.ok ? strictTick.data : staleTick.data;
    const timestamp = tick?.timestamp ? Date.parse(tick.timestamp) : NaN;
    const ageSeconds = Number.isFinite(timestamp) ? Math.round((Date.now() - timestamp) / 1000) : null;
    const bid = Number(tick?.bid), ask = Number(tick?.ask), mid = Number(tick?.mid);
    const quoteValid = [bid, ask, mid].every(Number.isFinite) && bid > 0 && ask >= bid && mid > 0;
    const bars = Array.isArray(candles.data?.bars) ? candles.data.bars : [];
    const lastBar = bars.length ? bars[bars.length - 1] : null;
    const live = strictTick.ok && quoteValid && ageSeconds !== null && ageSeconds >= 0 && ageSeconds <= 120;
    return reply({
      provider: "BiQuote",
      symbol: "XAUUSD",
      diagnostic_only: true,
      trading_use_approved: false,
      health: {
        http_status: health.http_status,
        status: health.data?.status ?? "unknown",
        timestamp: health.data?.timestamp ?? null,
        signalr_connections: health.data?.signalR?.connectionCount ?? null,
      },
      quote: {
        live_check: live ? "fresh_quote" : strictTick.http_status === 404 ? "no_quote_within_5_minutes" : "not_confirmed_live",
        http_status: strictTick.http_status,
        timestamp: tick?.timestamp ?? null,
        age_seconds: ageSeconds,
        bid: quoteValid ? bid : null,
        ask: quoteValid ? ask : null,
        mid: quoteValid ? mid : null,
        spread: quoteValid ? ask - bid : null,
        source: tick?.source ?? null,
        market_state: tick?.marketState ?? null,
      },
      candles: {
        http_status: candles.http_status,
        interval: "1m",
        returned: bars.length,
        latest_open_time: lastBar?.openTime ?? null,
        latest_is_open: lastBar?.isOpen ?? null,
        tick_volume: lastBar?.tickVolume ?? null,
      },
      limitations: [
        "BiQuote states its prices are indicative and may differ from OANDA:XAUUSD.",
        "Its FX/CFD volume fields are not exchange volume or order-flow data.",
        "This diagnostic does not write to market_data or affect the active Twelve Data feed.",
      ],
      checked_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("BiQuote diagnostic failed", error);
    return reply({ error: "BiQuote diagnostic failed", detail: String(error).slice(0, 180) }, 502);
  }
});