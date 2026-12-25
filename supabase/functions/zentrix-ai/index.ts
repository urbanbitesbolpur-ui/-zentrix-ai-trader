import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const rules = `You are the assistant inside ZENTRIX AI, a market analysis app for a beginner. Reply in simple words, in the user's language, under 90 words.
Use only the DATA given. Never invent prices, news, volume or order flow. The saved decision comes from fixed rules and you must never change or override it.
Never tell the user to enter a trade when the decision is not WATCH. WATCH is not a confirmed trade. The app never places trades.
If the data is missing or old, say so.
Return JSON only: {"answer": string, "action": "none" | "analyse" | "timeframe", "timeframe": "1m" | "5m" | "15m" | "1h" | "4h" | null}.
Use action "analyse" when the user asks for a new analysis and ANALYSED_NOW is false. Use "timeframe" when the user asks to see a timeframe.`;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return reply({ error: "Please sign in" }, 401);

  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const publishable = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default;
    const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;
    const userClient = createClient(url, publishable, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return reply({ error: "Please sign in again" }, 401);

    // This legacy endpoint reads privileged market data and a server-side AI key.
    // Authentication alone is insufficient: enforce the ZENTRIX owner allow-list.
    const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: ownerAccess, error: ownerError } = await admin
      .from("zentrix_owner_access").select("user_id")
      .eq("user_id", userData.user.id).maybeSingle();
    if (ownerError) {
      console.error("zentrix-ai owner authorization lookup failed", ownerError);
      return reply({ error: "Authorization could not be verified" }, 503);
    }
    if (!ownerAccess) return reply({ error: "This account is not authorized to use ZENTRIX AI" }, 403);

    const body = await req.json();
    const question = String(body?.question ?? "").trim().slice(0, 500);
    const symbol = String(body?.symbol ?? "XAUUSD").toUpperCase().slice(0, 12);
    if (!question) return reply({ error: "Type a question" }, 400);

    const { data: key, error: keyError } = await admin.rpc("get_gemini_key");
    if (keyError || !key) return reply({ error: "AI is not switched on yet: the free Gemini key is missing" }, 503);

    const [run, candles] = await Promise.all([
      admin.from("analysis_runs").select("grade,health_score,decision,data_quality,analysis,timeframe_context")
        .eq("user_id", userData.user.id).eq("instrument_symbol", symbol)
        .order("timeframe_context->>inspected_at", { ascending: false }).limit(1),
      admin.from("market_data").select("observed_at,open_price,high_price,low_price,close_price")
        .eq("instrument_symbol", symbol).eq("timeframe", "5m").order("observed_at", { ascending: false }).limit(30),
    ]);
    const data = {
      symbol, now: new Date().toISOString(), ANALYSED_NOW: Boolean(body?.analysed),
      saved_analysis: run.data?.[0] ?? null, latest_5m_candles_newest_first: candles.data ?? [],
    };

    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": String(key) },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: rules }] },
        contents: [{ role: "user", parts: [{ text: `DATA: ${JSON.stringify(data)}\nQUESTION: ${question}` }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout(45000),
    });
    const out = await res.json();
    if (!res.ok) {
      console.error("Gemini error", res.status, out?.error?.message);
      return reply({ error: res.status === 429 ? "Free AI limit reached. Try again later." : "AI could not answer right now" }, 502);
    }
    const text = out?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
    const parsed = JSON.parse(text);
    return reply({ answer: String(parsed.answer ?? ""), action: parsed.action ?? "none", timeframe: parsed.timeframe ?? null });
  } catch (error) {
    console.error("zentrix-ai failed", error);
    return reply({ error: "AI could not answer right now" }, 500);
  }
});
