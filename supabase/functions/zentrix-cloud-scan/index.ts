import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-zentrix-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;
    if (!url || !secret) return reply({ error: "Supabase server configuration is incomplete" }, 503);
    const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const supplied = req.headers.get("x-zentrix-cron-token");
    const { data: cronAuth, error: cronError } = await admin.from("zentrix_cron_auth").select("secret").eq("id", 1).maybeSingle();
    if (cronError || !cronAuth?.secret || !supplied || supplied !== cronAuth.secret) return reply({ error: "Invalid internal scan credential" }, 403);
    const { data: owner, error: ownerError } = await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
    if (ownerError || !owner) return reply({ error: "Private owner configuration is missing" }, 503);

    const now = new Date();
    const day = now.getUTCDay();
    const minuteOfDay = now.getUTCHours() * 60 + now.getUTCMinutes();
    const weekendClosed = day === 6 || (day === 0 && minuteOfDay < 22 * 60) || (day === 5 && minuteOfDay >= 21 * 60);

    const { data: newsSource } = await admin.from("data_sources").select("last_success_at,status,terms_verified")
      .eq("provider", "ShowMyTrades Economic Calendar").eq("data_category", "news").maybeSingle();
    const newsAge = newsSource?.last_success_at ? now.getTime() - Date.parse(newsSource.last_success_at) : Infinity;
    if (newsAge < 0 || newsAge > 15 * 60_000 || newsSource?.status !== "connected") {
      const newsResponse = await fetch(url + "/functions/v1/zentrix-news-sync?days=30", {
        method: "GET", headers: { "x-zentrix-cron-token": supplied }, signal: AbortSignal.timeout(20_000),
      });
      if (!newsResponse.ok) {
        const detail = await newsResponse.text();
        return reply({ ok: false, stage: "news_sync", status: newsResponse.status, detail: detail.slice(0, 250) }, 502);
      }
    }

    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const endOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    const { data: holidays } = await admin.from("news_events").select("title,scheduled_at,currency_code,impact,status")
      .eq("impact", "holiday").eq("currency_code", "USD").gte("scheduled_at", startOfDay).lt("scheduled_at", endOfDay);
    const holidayClosed = (holidays ?? []).some((e: any) => e.status !== "cancelled");
    if (weekendClosed || holidayClosed) {
      return reply({ ok: true, market_state: "closed", reason: weekendClosed ? "Outside the normal weekday XAU/USD session window." : "A USD market holiday is listed for today.", scanned_at: now.toISOString() });
    }

    const syncResponse = await fetch(url + "/functions/v1/zentrix-price-sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-zentrix-cron-token": supplied },
      body: JSON.stringify({ symbol: "XAUUSD", timeframe: "1m" }),
      signal: AbortSignal.timeout(25_000),
    });
    const sync = await syncResponse.json();
    if (!syncResponse.ok || sync?.ok === false) return reply({ ok: false, stage: "price_sync", status: syncResponse.status, detail: sync }, 502);

    const analysisResponse = await fetch(url + "/functions/v1/zentrix-analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-zentrix-cron-token": supplied },
      body: JSON.stringify({ symbol: "XAUUSD", mode: "market", prompt: "Scheduled background XAUUSD structure scan. Use only verified fresh data. Do not place trades." }),
      signal: AbortSignal.timeout(30_000),
    });
    const analysis = await analysisResponse.json();
    if (!analysisResponse.ok) return reply({ ok: false, stage: "analysis", status: analysisResponse.status, detail: analysis }, 502);

    return reply({
      ok: true, market_state: "open", scanned_at: now.toISOString(),
      price_sync: sync,
      analysis: {
        decision: analysis.decision, grade: analysis.grade, data_quality: analysis.data_quality,
        score: analysis.score, ai_status: analysis.ai_status, reason: analysis.detail?.reason ?? null,
      },
    });
  } catch (error) {
    console.error("Zentrix cloud scan failed", error);
    return reply({ ok: false, error: "Cloud scan failed safely" }, 500);
  }
});