import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";

const $ = (id) => document.getElementById(id);
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
let mode = "signin";
let busy = false;

function showMessage(message, error=false) { $("auth-message").textContent = message; $("auth-message").style.color = error ? "var(--red)" : "var(--amber)"; }
function setPill(text, state="muted") { const el=$("connection-pill"); el.textContent=text; el.className="pill "+state; }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function fmtDate(value) { if(!value) return "—"; return new Date(value).toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Kolkata"}); }

$("toggle-auth").addEventListener("click",()=>{
  mode=mode==="signin"?"signup":"signin";
  $("auth-title").textContent=mode==="signin"?"Welcome back":"Create your account";
  $("auth-subtitle").textContent=mode==="signin"?"Sign in to your Zentrix workspace.":"Register to access your private Zentrix workspace.";
  $("auth-submit").textContent=mode==="signin"?"Sign in":"Create account";
  $("toggle-auth").textContent=mode==="signin"?"Create a new account":"Already registered? Sign in";
  $("password").autocomplete=mode==="signin"?"current-password":"new-password"; showMessage("");
});

$("auth-form").addEventListener("submit", async (event)=>{
  event.preventDefault(); if(busy)return; busy=true;
  const button=$("auth-submit"); button.disabled=true; button.textContent="Please wait…";
  const email=$("email").value.trim(), password=$("password").value;
  try {
    const result=mode==="signin" ? await supabase.auth.signInWithPassword({email,password}) : await supabase.auth.signUp({email,password});
    if(result.error) throw result.error;
    if(mode==="signup" && !result.data.session) showMessage("Account created. Check your email to confirm, then sign in.");
    else { showMessage("Signed in successfully."); await renderApp(result.data.session); }
  } catch(error) { showMessage(error.message || "Authentication failed.",true); }
  finally {busy=false;button.disabled=false;button.textContent=mode==="signin"?"Sign in":"Create account";}
});

$("signout").addEventListener("click",async()=>{await supabase.auth.signOut();showAuth();});
$("refresh").addEventListener("click",()=>loadDashboard());
function showAuth(){ $("auth-view").classList.remove("hidden");$("dashboard-view").classList.add("hidden");$("signout").classList.add("hidden");setPill("SIGNED OUT","muted");}
async function renderApp(session){if(!session){showAuth();return;} $("auth-view").classList.add("hidden");$("dashboard-view").classList.remove("hidden");$("signout").classList.remove("hidden");setPill("AUTHENTICATED","good");$("today-label").textContent=new Date().toLocaleDateString("en-IN",{weekday:"short",day:"2-digit",month:"short",timeZone:"Asia/Kolkata"}).toUpperCase();await loadDashboard();}
function setBanner(title,detail,state="warn"){const b=$("system-banner");b.querySelector("b").textContent=title;b.querySelector("p").textContent=detail;b.querySelector(".status-dot").style.background=state==="good"?"var(--cyan)":state==="bad"?"var(--red)":"var(--amber)";}

async function loadDashboard(){
  $("refresh").disabled=true;
  try {
    const [statusResult, market, analyses, plans, alerts, prices] = await Promise.all([
      supabase.functions.invoke("zentrix-status",{method:"GET"}),
      supabase.from("market_data").select("id",{count:"exact",head:true}),
      supabase.from("analysis_runs").select("id",{count:"exact",head:true}),
      supabase.from("trade_plans").select("id",{count:"exact",head:true}),
      supabase.from("alerts").select("id,title,message,severity,created_at,related_symbol",{count:"exact"}).is("read_at",null).order("created_at",{ascending:false}).limit(5),
      supabase.from("market_data").select("instrument_symbol,timeframe,last_price,close_price,observed_at,quality_status,is_delayed").order("observed_at",{ascending:false}).limit(8)
    ]);
    $("market-count").textContent=market.count ?? "—"; $("analysis-count").textContent=analyses.count ?? "—"; $("plan-count").textContent=plans.count ?? "—"; $("alert-count").textContent=alerts.count ?? "—";
    if(statusResult.error){setBanner("Backend status unavailable",statusResult.error.message,"bad");renderProviders([]);}
    else {
      const data=statusResult.data||{};
      const ready=data.readiness||{};
      const isReady=ready.market_feed==="data_present_check_freshness" && (ready.provider_connections||0)>0;
      setBanner(isReady?"Backend has stored market data":"Backend connected — live feeds not configured",data.note||"Status reflects backend records, not a live trading connection.",isReady?"good":"warn");
      renderProviders(data.providers||[]);
    }
    if(alerts.error) $("alerts").innerHTML='<p class="empty">Alerts could not be loaded under current account permissions.</p>';
    else $("alerts").innerHTML=alerts.data?.length ? alerts.data.map(a=>'<div class="activity-row"><div><b>'+escapeHtml(a.title)+'</b><small>'+escapeHtml(a.message||"")+' · '+fmtDate(a.created_at)+'</small></div><span class="pill '+(a.severity==="critical"?"bad":"muted")+'">'+escapeHtml(a.severity||"INFO")+'</span></div>').join("") : '<p class="empty">No unread alerts. No opportunity is better than a fabricated one.</p>';
    if(prices.error) $("prices").innerHTML='<p class="empty">Market data is not available to this account.</p>';
    else $("prices").innerHTML=prices.data?.length?'<table class="data-table"><thead><tr><th>SYMBOL</th><th>TF</th><th>PRICE</th><th>QUALITY</th><th>OBSERVED (IST)</th></tr></thead><tbody>'+prices.data.map(p=>'<tr><td>'+escapeHtml(p.instrument_symbol)+'</td><td>'+escapeHtml(p.timeframe)+'</td><td>'+(p.last_price??p.close_price??"—")+'</td><td>'+escapeHtml(p.is_delayed?"DELAYED":p.quality_status)+'</td><td>'+fmtDate(p.observed_at)+'</td></tr>').join("")+'</tbody></table>':'<p class="empty">No market candles stored yet. Live price scanning is not active until a verified provider is connected.</p>';
  } catch(error){setBanner("Dashboard could not refresh",error.message||"Unexpected error","bad");}
  finally{$("refresh").disabled=false;}
}
function renderProviders(providers){
  $("providers").innerHTML=providers.length?providers.map(p=>{
    const ok=p.status==="connected",bad=p.status==="error"||p.status==="degraded";
    const state=ok?"good":bad?"bad":"warn";
    return '<div class="provider-row"><div><b>'+escapeHtml(p.provider)+'</b><small>'+escapeHtml(p.data_category)+' · '+escapeHtml(p.access_mode)+(p.terms_verified?" · terms verified":" · terms not verified")+'</small></div><span class="pill '+state+'">'+escapeHtml((p.status||"unknown").replaceAll("_"," ").toUpperCase())+'</span></div>';
  }).join(""):'<p class="empty">No provider status returned.</p>';
}
supabase.auth.onAuthStateChange((_event,session)=>{if(session)renderApp(session);else showAuth();});
const {data:{session}}=await supabase.auth.getSession(); if(session)await renderApp(session);else showAuth();
