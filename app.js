import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";

const $ = id => document.getElementById(id);
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});
let authMode="signin", busy=false, chart=null, candleSeries=null, activeTf="1m", currentSession=null;
let chartResizeObserver=null, lastSyncAt=0, lastSyncAttemptAt=0, syncBlockedUntil=0, syncInFlight=null, chartHasData=false;
const tfLabels={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","30m":"30 minutes","1h":"1 hour","4h":"4 hours","1d":"1 day"};
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function setPill(text,state="muted"){$("connection-pill").textContent=text;$("connection-pill").className="pill "+state;}
function authMessage(text,error=false){$("auth-message").textContent=text;$("auth-message").style.color=error?"var(--red)":"var(--amber)";}
function addMessage(role,title,text){document.querySelector(".welcome-state")?.remove();const el=document.createElement("div");el.className="chat-message "+role;const b=document.createElement("b");b.textContent=title;const p=document.createElement("p");p.textContent=text;el.append(b,p);$("chat-log").appendChild(el);$("chat-log").scrollTop=$("chat-log").scrollHeight;return el;}
function setChartMessage(html){$("chart-empty").style.display="grid";$("chart-empty").innerHTML=html;}
function showAuth(){$("auth-view").classList.remove("hidden");$("workspace").classList.add("hidden");$("signout").classList.add("hidden");setPill("SIGNED OUT");}
function showWorkspace(session){currentSession=session;$("auth-view").classList.add("hidden");$("workspace").classList.remove("hidden");$("signout").classList.remove("hidden");setPill("AUTHENTICATED","good");initChart();loadFeedStatus();loadChart().then(()=>syncMarket(selectedSymbol(),"initial"));}
$("toggle-auth").addEventListener("click",()=>{authMode=authMode==="signin"?"signup":"signin";$("auth-title").textContent=authMode==="signin"?"Welcome back":"Create your account";$("auth-subtitle").textContent=authMode==="signin"?"Sign in to your Zentrix workspace.":"Register for your private Zentrix workspace.";$("auth-submit").textContent=authMode==="signin"?"Sign in":"Create account";$("toggle-auth").textContent=authMode==="signin"?"Create a new account":"Already registered? Sign in";$("password").autocomplete=authMode==="signin"?"current-password":"new-password";authMessage("");});
$("auth-form").addEventListener("submit",async e=>{e.preventDefault();if(busy)return;busy=true;$("auth-submit").disabled=true;try{const email=$("email").value.trim(),password=$("password").value;const r=authMode==="signin"?await supabase.auth.signInWithPassword({email,password}):await supabase.auth.signUp({email,password});if(r.error)throw r.error;if(authMode==="signup"&&!r.data.session)authMessage("Account created. Check your email to confirm, then sign in.");else showWorkspace(r.data.session);}catch(err){authMessage(err.message||"Authentication failed.",true);}finally{busy=false;$("auth-submit").disabled=false;$("auth-submit").textContent=authMode==="signin"?"Sign in":"Create account";}});
$("signout").addEventListener("click",async()=>{await supabase.auth.signOut();currentSession=null;showAuth();});
function selectedSymbol(){return $("symbol").value;}
function initChart(){
  if(chart)return;
  if(!window.LightweightCharts){setChartMessage("Chart engine did not load.<br><small>Check your connection and reload Zentrix.</small>");return;}
  const host=$("chart");if(!host||host.clientWidth<10)return;
  chart=LightweightCharts.createChart(host,{width:host.clientWidth,height:host.clientHeight,layout:{background:{color:"#080d08"},textColor:"#a8b79f",fontFamily:"DM Mono, monospace"},grid:{vertLines:{color:"#172617"},horzLines:{color:"#172617"}},rightPriceScale:{borderColor:"#33452d",autoScale:true},timeScale:{borderColor:"#33452d",timeVisible:true,secondsVisible:false},crosshair:{mode:0},handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:true},handleScale:{axisPressedMouseMove:true,mouseWheel:true,pinch:true}});
  candleSeries=chart.addCandlestickSeries({upColor:"#b8f58a",downColor:"#ff8585",borderUpColor:"#b8f58a",borderDownColor:"#ff8585",wickUpColor:"#b8f58a",wickDownColor:"#ff8585"});
  if("ResizeObserver" in window){chartResizeObserver=new ResizeObserver(()=>{if(chart&&host.clientWidth>0)chart.applyOptions({width:host.clientWidth,height:host.clientHeight});});chartResizeObserver.observe(host);}
  window.addEventListener("resize",()=>{if(chart&&host.clientWidth>0)chart.applyOptions({width:host.clientWidth,height:host.clientHeight});});
}
async function loadChart(){
  if(!currentSession)return;
  if(!chart)initChart();
  if(!candleSeries){setChartMessage("Chart engine unavailable.<br><small>Reload the page after checking your internet connection.</small>");return;}
  const symbol=selectedSymbol();$("chart-symbol").textContent=symbol;$("chart-meta").textContent=tfLabels[activeTf]+" · Twelve Data stored candles";
  if(!chartHasData)setChartMessage("Loading verified candles…");
  const {data,error}=await supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at")
    .eq("instrument_symbol",symbol).eq("timeframe",activeTf)
    .order("observed_at",{ascending:false}).limit(500);
  if(error){setChartMessage("Unable to read market candles.<br><small>"+esc(error.message)+"</small>");return;}
  const seen=new Set();
  const rows=(data||[]).filter(r=>{
    const t=Math.floor(new Date(r.observed_at).getTime()/1000);
    const valid=Number.isFinite(t)&&[r.open_price,r.high_price,r.low_price,r.close_price].every(v=>v!==null&&Number.isFinite(Number(v)));
    if(!valid||seen.has(t))return false;seen.add(t);return true;
  }).reverse();
  if(!rows.length){candleSeries.setData([]);chartHasData=false;$("chart-price").textContent="—";$("chart-time").textContent="LAST CANDLE: —";setChartMessage("No candles are stored for "+esc(symbol)+" on "+esc(activeTf)+".<br><small>Tap Sync Twelve Data to request a fresh snapshot.</small>");$("feed-label").textContent="WAITING FOR DATA";return;}
  const series=rows.map(r=>({time:Math.floor(new Date(r.observed_at).getTime()/1000),open:Number(r.open_price),high:Number(r.high_price),low:Number(r.low_price),close:Number(r.close_price)}));
  candleSeries.setData(series);
  if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==activeTf)chart.timeScale().fitContent();
  chartHasData=true;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=activeTf;
  const last=rows[rows.length-1],received=last.received_at?new Date(last.received_at):null;
  $("chart-price").textContent=Number(last.close_price).toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date(last.observed_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  $("chart-empty").style.display="none";
  const age=Date.now()-new Date(last.observed_at).getTime();
  const freshness=age>=0&&age<120000?"FRESH":age>=0&&age<600000?"AGING":"STALE";
  $("chart-meta").textContent=tfLabels[activeTf]+" · "+rows.length+" candles · "+freshness;
  $("feed-label").textContent=freshness+" · "+(last.is_delayed?"DELAYED":"provider-labelled");
  $("feed-pill").textContent=freshness;$("feed-pill").className="pill "+(freshness==="FRESH"?"good":freshness==="AGING"?"warn":"bad");
  $("feed-detail").textContent="Last candle "+Math.max(0,Math.round(age/1000))+" seconds old. Received "+(received&&!isNaN(received)?received.toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}):"timestamp unavailable")+". Twelve Data REST snapshots; not a tick-level WebSocket stream.";
}
async function syncMarket(symbol,reason="manual",timeframe=null){
  if(!currentSession)return;
  if(syncInFlight)return syncInFlight;
  const now=Date.now();
  if(now<syncBlockedUntil){
    $("feed-label").textContent="SYNC PAUSED";
    $("feed-detail").textContent="Twelve Data recently rate-limited this feed. Zentrix is pausing refresh attempts to protect the free API allowance. Existing candles remain available with their original timestamps.";
    return null;
  }
  if(now-lastSyncAttemptAt<60000){
    $("feed-label").textContent="USING STORED CANDLES";
    return {ok:true,cached:true};
  }
  lastSyncAttemptAt=now;
  const btn=$("chart-refresh"),old=btn.textContent;btn.disabled=true;btn.textContent="Syncing…";
  $("feed-label").textContent="UPDATING MARKET DATA";
  syncInFlight=(async()=>{
    try{
      const {data,error}=await supabase.functions.invoke("zentrix-price-sync",{body:timeframe?{symbol,timeframe}:{symbol}});
      if(error)throw new Error(error.message||"Twelve Data request failed");
      if(!data||data.error||data.ok!==true)throw new Error(data?.detail||data?.error||"Provider did not confirm a successful sync");
      lastSyncAt=Date.now();syncBlockedUntil=0;
      await loadChart();await loadFeedStatus();
      if(reason==="manual")addMessage("assistant","MARKET DATA","Latest available "+symbol+" candles have been refreshed from Twelve Data. This is a periodic data snapshot, not tick-by-tick streaming.");
      return data;
    }catch(err){
      const message=err.message||"Unknown error";
      syncBlockedUntil=Date.now()+180000;
      $("feed-label").textContent="SYNC PAUSED";
      $("feed-detail").textContent="Twelve Data refresh paused for 3 minutes after a provider error: "+message+". Existing candles remain available with their original timestamps.";
      if(reason==="manual")addMessage("assistant","DATA FEED","Twelve Data could not refresh right now. Zentrix has paused further requests for 3 minutes to avoid exhausting the free API allowance. Existing candles are unchanged.");
      await loadChart();return null;
    }finally{btn.disabled=false;btn.textContent=old;syncInFlight=null;}
  })();
  return syncInFlight;
}
async function loadFeedStatus(){
  const {data,error}=await supabase.functions.invoke("zentrix-status",{method:"GET"});
  if(error){$("feed-detail").textContent="Provider status unavailable: "+error.message;return;}
  const providers=data?.providers||[];const price=providers.filter(p=>p.data_category==="price");
  const source=price.find(p=>p.provider==="Twelve Data");
  const successAt=source?.last_success_at?Date.parse(source.last_success_at):NaN;
  const successAge=Number.isFinite(successAt)?Date.now()-successAt:Infinity;
  const ready=source?.status==="connected"&&successAge>=0&&successAge<=10*60*1000;
  if(!chartHasData){$("feed-pill").textContent=ready?"RECENT SYNC":source?.status==="connected"?"LAST SYNC AGED":"NOT CONFIGURED";$("feed-pill").className="pill "+(ready?"good":source?.status==="connected"?"warn":"bad");}
  if(!ready){
    const last=Number.isFinite(successAt)?new Date(successAt).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
    $("feed-detail").textContent=source?.status==="connected"?"Provider record says connected, but its last successful sync was "+last+". Treat stored candles as historical until fresh timestamps arrive.":"Twelve Data is not confirmed connected. No synthetic prices will be shown.";
  }
}
$("symbol").addEventListener("change",async()=>{chartHasData=false;await loadChart();await syncMarket(selectedSymbol(),"symbol-change",activeTf);});
$("chart-refresh").addEventListener("click",()=>syncMarket(selectedSymbol(),"manual",activeTf));
const AUTO_SYNC_MS=6*60*1000;
setInterval(()=>{
  if(!currentSession||document.visibilityState!=="visible")return;
  if(Date.now()-lastSyncAt>=AUTO_SYNC_MS)syncMarket(selectedSymbol(),"auto",activeTf);
},15000);
document.addEventListener("visibilitychange",()=>{
  if(currentSession&&document.visibilityState==="visible"&&Date.now()-lastSyncAt>=AUTO_SYNC_MS){
    syncMarket(selectedSymbol(),"auto",activeTf);
  } else if(currentSession&&document.visibilityState==="visible"){
    loadChart();
  }
});
$("timeframes").addEventListener("click",e=>{const b=e.target.closest("button[data-tf]");if(!b)return;activeTf=b.dataset.tf;document.querySelectorAll("#timeframes button").forEach(x=>x.classList.toggle("active",x===b));chartHasData=false;loadChart().then(()=>syncMarket(selectedSymbol(),"timeframe-change",activeTf));});
function formatAnalystResponse(raw,symbol,prompt=""){
  let value=String(raw||"").replace(/\\n/g,"\n").replace(/\r/g,"").replace(/\*\*/g,"").replace(/[*_\`#]/g,"").trim();
  const isPosition=/(already|just|have|has|got).{0,35}(executed|placed|opened|entered)|\b(position|running trade|in a trade|my trade)\b/i.test(prompt);
  value=value.replace(/^\s*(?:[-•]|\d+[.)])\s*/gm,"").replace(/\n{3,}/g,"\n\n");
  if(isPosition){
    value=value.replace(/(?:Execution status|Manual execution only)[\s\S]*$/i,"").trim();
    return value;
  }
  const re=/(Decision|Why|What's missing|What is missing|Next safe action)\s*:\s*/ig;
  const matches=[...value.matchAll(re)];
  if(!matches.length){
    return "Decision: "+(value||"No reliable analysis was returned.")+"\n\nWhat's missing: Not clearly specified.\n\nNext safe action: Wait for a verified assessment.";
  }
  const fields={};
  for(let i=0;i<matches.length;i++){
    const key=matches[i][1].toLowerCase().replace("what is missing","what's missing");
    const from=matches[i].index+matches[i][0].length;
    const to=i+1<matches.length?matches[i+1].index:value.length;
    fields[key]=value.slice(from,to).trim().replace(/[.\s]+$/,"");
  }
  return "Decision: "+(fields["decision"]||"No trade")+
    "\n\nWhy: "+(fields["why"]||"The available evidence does not justify an entry.")+
    "\n\nWhat's missing: "+(fields["what's missing"]||"No critical data was specified.")+
    "\n\nNext safe action: "+(fields["next safe action"]||"Wait for the required evidence.");
}
function renderAnalysis(d){
  const a=d.analysis||{}, t=a.timeframes||{}, c=a.confirmations||{};
  const decision=String(d.decision||a.decision||"NO_TRADE").toUpperCase();
  const grade=d.grade||a.grade||"—";
  const quality=d.data_quality||"unknown";
  const label=decision==="WATCH"?"POTENTIAL SETUP":decision==="INSUFFICIENT_DATA"?"ANALYSIS UNAVAILABLE":"NO TRADE";
  const lines=[label+" · "+(d.symbol||selectedSymbol())];
  if(decision==="WATCH")lines.push("A setup candidate has passed structural checks, but it is not an instruction to enter.");
  else if(decision==="INSUFFICIENT_DATA")lines.push("I can't make a reliable decision because the required market history or data quality is insufficient.");
  else lines.push("I don't see enough confirmed evidence to justify an entry. Staying out is the safer decision.");
  lines.push("");
  lines.push("SETUP QUALITY: "+grade+(Number.isFinite(Number(d.score))?" · "+d.score+"/100":""));
  lines.push("DATA: "+(quality==="verified"?"Verified candle records":quality==="stale"?"Stale candles":"Data not sufficiently verified"));
  if(a.reason)lines.push("Why: "+a.reason);
  const checks=[];
  if(Object.keys(c).length){
    if(c.higher_timeframe_alignment!==undefined)checks.push("Higher-timeframe direction "+(c.higher_timeframe_alignment?"agrees":"is not aligned"));
    if(c.liquidity_sweep!==undefined)checks.push(c.liquidity_sweep?"A liquidity sweep is present":"No confirmed liquidity sweep");
    if(c.market_structure_shift!==undefined)checks.push(c.market_structure_shift?"A market structure shift is present":"No confirmed market structure shift");
    if(c.fair_value_gap!==undefined)checks.push(c.fair_value_gap?"A fair value gap is present":"No confirmed fair value gap");
    if(c.premium_discount_alignment!==undefined)checks.push(c.premium_discount_alignment?"Price location supports the direction":"Price location does not support the direction");
    if(c.news_calendar_fresh!==undefined&&!c.news_calendar_fresh)checks.push("Economic calendar freshness could not be confirmed");
    if(c.high_impact_news_clear!==undefined&&!c.high_impact_news_clear)checks.push("High-impact news risk is not cleared");
  }
  if(checks.length){lines.push("");lines.push("WHAT I CHECKED");checks.forEach(x=>lines.push("• "+x+"."));}
  if(Object.keys(t).length){
    lines.push("");lines.push("TIMEFRAME VIEW");
    for(const tf of ["1h","5m","1m"]){const s=t[tf];if(!s)continue;
      lines.push(tf.toUpperCase()+": "+(s.direction==="none"?"No clear direction":s.direction.toUpperCase()+" structure")+
        "; price is in "+(s.premiumDiscount||"unknown")+"; last candle "+(s.lastClose??"unavailable")+".");
    }
  } else if(a.available_bars){
    lines.push("");lines.push("Available candles: 1m "+(a.available_bars["1m"]??0)+", 5m "+(a.available_bars["5m"]??0)+", 1h "+(a.available_bars["1h"]??0)+".");
  }
  if(a.nearby_news?.length){lines.push("");lines.push("Nearby calendar events: "+a.nearby_news.map(n=>n.title+" ("+n.impact+")").join("; ")+".");}
  lines.push("");
  lines.push(decision==="WATCH"?"Next: broker-price, spread and risk checks are still required before considering a manual entry.":"My decision: wait. I'll only flag a setup when the required evidence is present.");
  return lines.join("\n");
}
function isMarketAnalysisPrompt(prompt){
  return /\b(analy[sz]e|analysis|scan|market structure|current structure|current market|trade setup|setup candidate|buy signal|sell signal|trading signal|give me a trade|find a trade|entry now|current price|live price|what is xauusd doing|what is btc doing)\b/i.test(prompt)
    || /\b(buy|sell)\s+(candidate|setup|signal)\b/i.test(prompt);
}
function isLiveChartQuestion(prompt){
  return /\b(?:can|could|do|does)\s+(?:you|zentrix)\s+(?:read|see|view|access|check)\b/i.test(prompt)
    && /\b(?:live|current|real[- ]time)\b/i.test(prompt)
    && /\b(?:chart|market|xauusd|xau\/usd)\b/i.test(prompt);
}
async function getChartAccessAnswer(symbol){
  const [{data:status,error:statusError},{data:candle,error:candleError}]=await Promise.all([
    supabase.functions.invoke("zentrix-status",{method:"GET"}),
    supabase.from("market_data").select("observed_at,quality_status,is_delayed,close_price")
      .eq("instrument_symbol",symbol).eq("timeframe",activeTf)
      .order("observed_at",{ascending:false}).limit(1).maybeSingle()
  ]);
  if(statusError||!status)return "I can’t confirm live chart access right now because the feed status could not be verified. I won’t guess from old prices.";
  const source=(status.providers||[]).find(p=>p.provider==="Twelve Data"&&p.data_category==="price");
  const lastSuccess=source?.last_success_at?new Date(source.last_success_at):null;
  const lastCandle=candle?.observed_at?new Date(candle.observed_at):null;
  const ageMs=lastCandle?Date.now()-lastCandle.getTime():Infinity;
  const maxAge={"1m":120000,"5m":600000,"15m":1800000,"30m":3600000,"1h":7200000,"4h":28800000,"1d":172800000}[activeTf]||120000;
  const fresh=!candleError&&source?.status==="connected"&&lastCandle&&Number.isFinite(ageMs)&&ageMs>=0&&ageMs<=maxAge&&candle.quality_status==="valid"&&!candle.is_delayed;
  const time=d=>d&&!isNaN(d)?d.toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
  if(fresh)return "Yes. I can read the latest verified "+symbol+" "+activeTf+" candle, timestamped "+time(lastCandle)+". The feed uses periodic Twelve Data snapshots, not tick-by-tick streaming.";
  const reason=String(source?.last_error_summary||"").toLowerCase().includes("credit")||String(source?.last_error_summary||"").toLowerCase().includes("limit")
    ?"Twelve Data has rate-limited the free API allowance."
    :"The provider is not currently confirming a healthy live feed.";
  return "Not reliably right now. "+reason+" Last successful provider sync: "+time(lastSuccess)+". Latest stored "+symbol+" "+activeTf+" candle: "+time(lastCandle)+". I can explain chart concepts, but I won’t describe these stored candles as live market conditions.";
}
function isFeedProbePrompt(prompt){
  return /\b(?:test|check|probe)\b/i.test(prompt) && /\b(?:biquote|alternate feed|alternative feed|other feed)\b/i.test(prompt);
}
async function runAnalysis(prompt){
  if(busy)return;busy=true;$("send-analysis").disabled=true;
  const symbol=selectedSymbol();const chartAccessQuestion=isLiveChartQuestion(prompt);const feedProbeQuestion=isFeedProbePrompt(prompt);const marketMode=!chartAccessQuestion&&!feedProbeQuestion&&isMarketAnalysisPrompt(prompt);addMessage("user","YOU",prompt);
  const wait=addMessage("assistant","ZENTRIX",marketMode?"I’m checking verified market data for this analysis.":feedProbeQuestion?"I’m checking the separate BiQuote feed.":"");
  try{
    if(chartAccessQuestion){wait.querySelector("p").textContent=await getChartAccessAnswer(symbol);return;}
    if(feedProbeQuestion){
      const {data,error}=await supabase.functions.invoke("zentrix-biquote-test",{body:{}});
      if(error||data?.error){wait.querySelector("p").textContent="BiQuote diagnostic could not complete: "+(data?.detail||data?.error||error?.message||"Unknown error");return;}
      const q=data.quote||{}, h=data.health||{}, c=data.candles||{};
      const stamp=q.timestamp?new Date(q.timestamp).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not supplied";
      const price=q.mid!==null&&q.mid!==undefined?String(q.mid):"unavailable";
      wait.querySelector("p").textContent="BIQUOTE TEST — "+(q.live_check==="fresh_quote"?"FRESH QUOTE CONFIRMED":"NO FRESH QUOTE — STALE OR UNAVAILABLE")+"\nHealth service: "+(h.status||"unknown")+"; checked "+(h.timestamp||"timestamp unavailable")+"\nXAUUSD mid: "+price+"; bid: "+(q.bid??"—")+"; ask: "+(q.ask??"—")+"; spread: "+(q.spread??"—")+"\nQuote timestamp: "+stamp+"; age: "+(q.age_seconds===null?"unknown":q.age_seconds+" seconds")+"; source: "+(q.source||"not identified")+"\nMarket state: "+(q.market_state||"not supplied")+"\n1m candles returned: "+(c.returned??0)+"; latest: "+(c.latest_open_time||"unavailable")+"\n\nRead-only diagnostic only. A healthy service does not mean a live market quote. BiQuote prices are indicative, may differ from OANDA:XAUUSD, and are not approved for trading decisions.";
      return;
    }
    if(marketMode){
      const sync=await syncMarket(symbol,"analysis");
      if(!sync){wait.querySelector("p").textContent="I can’t verify fresh market data right now, so I won’t give you a trade from stale prices. Please try again shortly.";return;}
    }
    const {data,error}=await supabase.functions.invoke("zentrix-analyze",{body:{symbol,prompt,mode:marketMode?"market":"conversation"}});
    if(error||data?.error){
      let message=data?.detail||data?.error||error?.message||"Unknown error";
      if(error?.context&&typeof error.context.json==="function"){
        try{const body=await error.context.json();message=body?.instruction||body?.error||body?.message||message;}catch(_){}
      }
      wait.querySelector("p").textContent=marketMode ? ("I couldn’t complete the market analysis: "+message) : ("I couldn’t reply just now: "+message+". Please try again.");
      return;
    }
    const safeDecision=String(data.decision||"NO_TRADE").toUpperCase();
    const aiText=String(data.analyst_response||"").trim();
    const heading=safeDecision==="WATCH"?"POTENTIAL SETUP":safeDecision==="INSUFFICIENT_DATA"?"ANALYSIS UNAVAILABLE":"NO TRADE";
    wait.querySelector("p").textContent=aiText ? (marketMode ? formatAnalystResponse(aiText,symbol,prompt) : aiText) : renderAnalysis(data);
  }catch(err){wait.querySelector("p").textContent="NO TRADE — request failed safely: "+(err.message||"Unknown error");}
  finally{busy=false;$("send-analysis").disabled=false;}
}
$("chat-form").addEventListener("submit",e=>{e.preventDefault();const p=$("prompt").value.trim();if(!p)return;$("prompt").value="";runAnalysis(p);});
$("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("chat-form").requestSubmit();}});
supabase.auth.onAuthStateChange((_event,session)=>{if(session&&!currentSession)showWorkspace(session);else if(!session&&currentSession){currentSession=null;showAuth();}});
const {data:{session}}=await supabase.auth.getSession();if(session)showWorkspace(session);else showAuth();

// Suggested prompts are shortcuts into the same verified analysis workflow.
document.querySelectorAll("[data-prompt]").forEach(button=>button.addEventListener("click",()=>{ $("prompt").value=button.dataset.prompt; $("chat-form").requestSubmit(); }));
