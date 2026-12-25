import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET") return reply({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return reply({ error: "Authentication required" }, 401);
  }

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const publishableMap = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    const secretMap = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const publishableKey = publishableMap.default;
    const secretKey = secretMap.default;

    if (!url || !publishableKey || !secretKey) {
      return reply({ error: "Supabase server configuration is incomplete" }, 503);
    }

    const userClient = createClient(url, publishableKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);

    const admin = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: ownerAccess, error: ownerAccessError } = await admin.from("zentrix_owner_access").select("user_id").eq("user_id", userData.user.id).maybeSingle();
    if (ownerAccessError || !ownerAccess) return reply({ error: "This Zentrix workspace is private to its owner.", code: "PRIVATE_WORKSPACE" }, 403);

    const [sourcesResult, marketCountResult, latestResult] = await Promise.all([
      admin.from("data_sources")
        .select("provider,data_category,access_mode,status,terms_verified,last_success_at,last_error_summary")
        .order("provider"),
      admin.from("market_data").select("id", { count: "exact", head: true }),
      admin.from("market_data")
        .select("instrument_symbol,timeframe,received_at,quality_status,is_delayed")
        .order("received_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (sourcesResult.error || marketCountResult.error || latestResult.error) {
      console.error("Zentrix status query failed", sourcesResult.error, marketCountResult.error, latestResult.error);
      return reply({ error: "Unable to read Zentrix status data" }, 500);
    }

    const sources = sourcesResult.data ?? [];
    const configured = sources.filter((s) => s.status === "connected").length;
    const marketRows = marketCountResult.count ?? 0;

    return reply({
      application: "Zentrix AI Trader",
      status: marketRows > 0 && configured > 0 ? "partially_operational" : "backend_ready_data_not_connected",
      checked_at: new Date().toISOString(),
      user_id: userData.user.id,
      market_data: {
        stored_rows: marketRows,
        latest_record: latestResult.data ?? null,
      },
      providers: sources,
      readiness: {
        database: "connected",
        authenticated_session: "valid",
        market_feed: marketRows > 0 ? "data_present_check_freshness" : "not_connected",
        provider_connections: configured,
        edge_analysis_engine: "deployed_waiting_for_market_data",
        news_feed: sources.some((s) => s.data_category === "news" && s.status === "connected") ? "connected" : "not_connected",
      },
      note: "This endpoint reports stored backend state and deployed engine availability. It does not claim live market prices or generate trade signals unless verified data is present.",
    });
  } catch (error) {
    console.error("Zentrix status error", error);
    return reply({ error: "Unexpected status check failure" }, 500);
  }
});