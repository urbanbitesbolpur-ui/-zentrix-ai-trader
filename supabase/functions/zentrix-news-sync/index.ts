import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-zentrix-cron-token",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const currencySymbols: Record<string, string[]> = {
  USD: ["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD", "XAUUSD", "XAGUSD", "BTCUSD", "US30", "NAS100", "SPX500", "USOIL"],
  EUR: ["EURUSD", "EURGBP", "EURJPY", "EURCHF", "EURAUD", "EURNZD", "EURCAD"],
  GBP: ["GBPUSD", "EURGBP", "GBPJPY", "GBPCHF", "GBPAUD", "GBPCAD", "GBPNZD"],
  JPY: ["USDJPY", "EURJPY", "GBPJPY", "AUDJPY", "CADJPY", "CHFJPY", "NZDJPY"],
  AUD: ["AUDUSD", "AUDJPY", "AUDCAD", "AUDCHF", "EURAUD", "GBPAUD", "AUDNZD"],
  NZD: ["NZDUSD", "NZDJPY", "NZDCAD", "NZDCHF", "EURNZD", "GBPNZD", "AUDNZD"],
  CAD: ["USDCAD", "CADJPY", "CADCHF", "AUDCAD", "EURCAD", "GBPCAD", "NZDCAD"],
  CHF: ["USDCHF", "CHFJPY", "EURCHF", "GBPCHF", "AUDCHF", "NZDCHF", "CADCHF"],
  CNY: ["USDCNH", "CN50"],
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET") return reply({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  const cronToken = req.headers.get("x-zentrix-cron-token");

  try {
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
    if (!isCron) {
      if (!authHeader?.startsWith("Bearer ") || !publishableKey) return reply({ error: "Authentication required" }, 401);
      const userClient = createClient(url, publishableKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: userData, error: userError } = await userClient.auth.getUser();
      if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);
      userId = userData.user.id;
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").eq("user_id", userData.user.id).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "This Zentrix workspace is private to its owner.", code: "PRIVATE_WORKSPACE" }, 403);
    } else {
      const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
      if (ownerAccessError || !ownerAccess) return reply({ error: "Private owner configuration is missing." }, 503);
      userId = ownerAccess.user_id;
    }

    const requestedDays = Number(new URL(req.url).searchParams.get("days") ?? "30");
    const days = Number.isInteger(requestedDays) ? Math.min(30, Math.max(1, requestedDays)) : 30;

    const upstream = await fetch(
      `https://showmytrades.com/api/public/calendar/v1?impact=all&days=${days}&format=json`,
      { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(12000) },
    );
    if (!upstream.ok) {
      const detail = await upstream.text();
      throw new Error(`Calendar provider returned HTTP ${upstream.status}: ${detail.slice(0, 200)}`);
    }

    const payload = await upstream.json();
    if (!Array.isArray(payload.events) || typeof payload.server_time !== "number") {
      throw new Error("Calendar provider response failed validation");
    }

    const rows = payload.events.map((event: Record<string, unknown>) => {
      const currency = String(event.currency ?? "").toUpperCase();
      const title = String(event.title ?? "").trim();
      const providerEventId = String(event.id ?? "").trim();
      const eventTime = String(event.time ?? "");
      const parsedTime = new Date(eventTime);
      const impactRaw = String(event.impact ?? "unknown").toLowerCase();
      const impact = ["low", "medium", "high", "holiday"].includes(impactRaw) ? impactRaw : "unknown";
      const actual = String(event.actual ?? "");
      const status = actual.trim() !== "" ? "released" : "scheduled";

      if (!title || !providerEventId || !Number.isFinite(parsedTime.getTime()) || !/^[A-Z]{3}$/.test(currency)) {
        throw new Error("Calendar event failed required-field validation");
      }

      return {
        provider: "ShowMyTrades",
        provider_event_id: providerEventId,
        title,
        country_code: currency,
        currency_code: currency,
        impact,
        scheduled_at: parsedTime.toISOString(),
        released_at: status === "released" ? parsedTime.toISOString() : null,
        actual_value: actual || null,
        forecast_value: String(event.forecast ?? "") || null,
        previous_value: String(event.previous ?? "") || null,
        source_url: "https://showmytrades.com/tools/economic-calendar",
        source_published_at: event.forecast_updated_at ? String(event.forecast_updated_at) : null,
        status,
        affected_symbols: currencySymbols[currency] ?? [],
        raw_metadata: {
          source_status: event.status ?? null,
          moved_from: event.moved_from ?? null,
          confidence: event.confidence ?? null,
          period: event.period ?? null,
          forecast_updated_at: event.forecast_updated_at ?? null,
          provider_server_time: payload.server_time,
          provider_generated_at: payload.generated_at ?? null,
          attribution: payload.attribution ?? null,
        },
      };
    });

    const { data: priorNewsSource, error: priorNewsSourceError } = await admin.from("data_sources")
      .select("terms_verified")
      .eq("provider", "ShowMyTrades Economic Calendar")
      .eq("data_category", "news")
      .maybeSingle();
    if (priorNewsSourceError) throw new Error(`Provider approval state could not be read: ${priorNewsSourceError.message}`);

    const { error: upsertError } = await admin
      .from("news_events")
      .upsert(rows, { onConflict: "provider,provider_event_id" });
    if (upsertError) throw new Error(`Database upsert failed: ${upsertError.message}`);

    const { error: sourceError } = await admin
      .from("data_sources")
      .upsert({
        provider: "ShowMyTrades Economic Calendar",
        data_category: "news",
        coverage: {
          currencies: ["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "CNY"],
          event_types: ["economic_releases", "central_bank_decisions", "central_bank_speeches", "market_holidays"],
          refresh_guidance: "15 minutes",
          terms_review_required: true,
          provider_url: "https://showmytrades.com/docs/api/economic-calendar",
        },
        access_mode: "free",
        status: "connected",
        last_success_at: new Date().toISOString(),
        last_error_at: null,
        last_error_summary: null,
        // Never auto-approve provider terms; preserve an explicit owner verification if present.
        terms_verified: priorNewsSource?.terms_verified === true,
      }, { onConflict: "provider,data_category" });
    if (sourceError) throw new Error(`Provider status update failed: ${sourceError.message}`);

    return reply({
      ok: true,
      provider: "ShowMyTrades",
      fetched_at: new Date().toISOString(),
      provider_server_time: payload.server_time,
      events_received: rows.length,
      events_upserted: rows.length,
      currencies: ["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "CNY"],
      window_days: days,
      user_id: userId,
      limitations: [
        "This is an economic calendar, not a breaking-news headline feed.",
        "Provider data is cached and is not a tick-by-tick release wire.",
        "No market prices or trade signals are generated by this function.",
        "Provider terms and permitted reuse still require review before public redistribution.",
      ],
    });
  } catch (error) {
    console.error("Zentrix news sync failed", error);
    return reply({ error: "News synchronization failed", detail: String(error).slice(0, 400) }, 502);
  }
});