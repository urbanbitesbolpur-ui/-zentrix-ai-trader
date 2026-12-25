import { createClient } from "npm:@supabase/supabase-js@2";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

const SYMBOLS: Record<string, string> = {
  XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
  EURUSD: "EUR/USD", GBPUSD: "GBP/USD", USDJPY: "USD/JPY", USDCHF: "USD/CHF",
  USDCAD: "USD/CAD", AUDUSD: "AUD/USD", NZDUSD: "NZD/USD",
  EURJPY: "EUR/JPY", GBPJPY: "GBP/JPY", EURGBP: "EUR/GBP", EURCHF: "EUR/CHF",
  EURCAD: "EUR/CAD", EURAUD: "EUR/AUD", EURNZD: "EUR/NZD", GBPCHF: "GBP/CHF",
  GBPCAD: "GBP/CAD", GBPAUD: "GBP/AUD", GBPNZD: "GBP/NZD", AUDJPY: "AUD/JPY",
  AUDCAD: "AUD/CAD", AUDCHF: "AUD/CHF", AUDNZD: "AUD/NZD", NZDJPY: "NZD/JPY",
  NZDCAD: "NZD/CAD", NZDCHF: "NZD/CHF", CADJPY: "CAD/JPY", CADCHF: "CAD/CHF",
  CHFJPY: "CHF/JPY", BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
  QQQ: "QQQ", SPY: "SPY", DIA: "DIA"
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

Deno.serve(async (req: Request) => {
  const upgrade = req.headers.get("upgrade") || "";
  if (upgrade.toLowerCase() !== "websocket") return json({ error: "WebSocket upgrade required" }, 426);

  const url = new URL(req.url);
  const offeredProtocols = (req.headers.get("sec-websocket-protocol") || "").split(",").map((p) => p.trim());
  const jwtProtocol = offeredProtocols.find((p) => p.startsWith("jwt-")) || "";
  const token = jwtProtocol ? jwtProtocol.slice(4) : (url.searchParams.get("token") || "");
  const symbol = (url.searchParams.get("symbol") || "").toUpperCase();
  if (!token || token.length > 4096) return json({ error: "Authenticated session token required" }, 401);
  const providerSymbol = SYMBOLS[symbol];
  if (!providerSymbol) return json({ error: "Unsupported symbol" }, 400);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const publishable = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}").default;
  const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default;
  if (!supabaseUrl || !publishable || !secret) return json({ error: "Server configuration unavailable" }, 503);

  const userClient = createClient(supabaseUrl, publishable, {
    global: { headers: { Authorization: "Bearer " + token } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: userData, error: authError } = await userClient.auth.getUser();
  if (authError || !userData.user) return json({ error: "Invalid or expired session" }, 401);

  const admin = createClient(supabaseUrl, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: owner, error: ownerError } = await admin.from("zentrix_owner_access")
    .select("user_id").eq("user_id", userData.user.id).maybeSingle();
  if (ownerError || !owner) return json({ error: "Private workspace access denied" }, 403);

  const { data: apiKey, error: keyError } = await admin.rpc("get_twelve_data_key");
  if (keyError || !apiKey) return json({ error: "Live market feed is not configured" }, 503);

  const { socket, response } = Deno.upgradeWebSocket(req, jwtProtocol ? { protocol: jwtProtocol } : {});
  let upstream: WebSocket | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let rotation: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const send = (payload: unknown) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };
  const closeAll = (code = 1000, reason = "closed") => {
    if (closed) return;
    closed = true;
    if (heartbeat !== null) clearInterval(heartbeat);
    if (rotation !== null) clearTimeout(rotation);
    try { if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close(code, reason); } catch (_) {}
    try { if (socket.readyState < WebSocket.CLOSING) socket.close(code, reason); } catch (_) {}
  };

  socket.onopen = () => {
    send({ type: "stream_connecting", provider: "Twelve Data", symbol, provider_symbol: providerSymbol });
    try {
      upstream = new WebSocket("wss://ws.twelvedata.com/v1/quotes/price?apikey=" + encodeURIComponent(String(apiKey)));
      upstream.onopen = () => {
        if (closed || !upstream) return;
        upstream.send(JSON.stringify({ action: "subscribe", params: { symbols: providerSymbol } }));
        heartbeat = setInterval(() => {
          if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify({ action: "heartbeat" }));
        }, 10_000);
        send({ type: "stream_connected", provider: "Twelve Data", symbol, provider_symbol: providerSymbol, server_time: new Date().toISOString() });
      };
      upstream.onmessage = (event) => {
        if (closed) return;
        try {
          const payload = JSON.parse(String(event.data));
          if (payload.event === "price") {
            send({
              type: "tick",
              provider: "Twelve Data",
              symbol,
              provider_symbol: payload.symbol || providerSymbol,
              timestamp: Number(payload.timestamp),
              price: Number(payload.price),
              bid: payload.bid == null ? null : Number(payload.bid),
              ask: payload.ask == null ? null : Number(payload.ask),
              received_at: new Date().toISOString()
            });
          } else if (payload.event === "subscribe-status") {
            send({ type: "subscription_status", payload });
            if (Array.isArray(payload.fails) && payload.fails.length) send({ type: "stream_error", permanent: true, message: "Provider rejected the symbol subscription. Check Twelve Data WebSocket plan and symbol access.", details: payload.fails });
          } else if (payload.status === "error" || payload.event === "error") {
            send({ type: "stream_error", permanent: true, message: String(payload.message || payload.code || "Provider stream error").slice(0, 300) });
          }
        } catch (_) {
          send({ type: "stream_error", message: "Unrecognised market-data message received." });
        }
      };
      upstream.onerror = () => send({ type: "stream_error", permanent: false, message: "Twelve Data live stream connection failed; reconnecting." });
      upstream.onclose = () => {
        if (!closed) {
          send({ type: "stream_disconnected", provider: "Twelve Data", server_time: new Date().toISOString() });
          closeAll(1012, "provider stream closed");
        }
      };
      // Rotate before the Free-plan Edge Function wall-clock limit. Client reconnects
      // with its current session token and resumes from the next provider tick.
      rotation = setTimeout(() => {
        send({ type: "stream_restarting", reason: "scheduled_connection_rotation" });
        closeAll(1012, "scheduled reconnect");
      }, 110_000);
    } catch (error) {
      send({ type: "stream_error", message: String(error).slice(0, 300) });
      closeAll(1011, "upstream connection failed");
    }
  };
  socket.onmessage = (event) => {
    try {
      const message = JSON.parse(String(event.data));
      if (message?.type === "close") closeAll(1000, "client requested close");
      // Client cannot change symbols or create additional upstream subscriptions.
    } catch (_) {}
  };
  socket.onerror = () => closeAll(1011, "client socket error");
  socket.onclose = () => closeAll(1000, "client disconnected");

  const lifetime = new Promise<void>((resolve) => {
    const prior = socket.onclose;
    socket.onclose = (event) => {
      try { if (typeof prior === "function") prior.call(socket, event); } catch (_) {}
      closeAll(1000, "client disconnected");
      resolve();
    };
  });
  // Supabase Edge Runtime keeps the worker alive while the upgraded socket is active.
  // The bounded 110s rotation ensures this promise resolves before the Free-plan limit.
  EdgeRuntime.waitUntil(lifetime);
  return response;
});
