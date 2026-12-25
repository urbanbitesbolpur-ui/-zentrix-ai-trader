import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";

const $ = id => document.getElementById(id);
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});
let authMode="signin", busy=false, chart=null, candleSeries=null, activeTf="1m", currentSession=null;
let chartResizeObserver=null, lastSyncAt=0, lastSyncAttemptAt=0, syncBlockedUntil=0, syncInFlight=null, chartHasData=false, overlayCanvas=null, overlayCtx=null, overlaysEnabled=true, overlayFilter="all", latestAnalysis=null, priceSourceTrusted=false, marketDataChannel=null, realtimeReloadTimer=null, pendingRealtimeRow=null;
const tfLabels={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","30m":"30 minutes","1h":"1 hour","4h":"4 hours","1d":"1 day"};
const tfSeconds={"1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600,"4h":14400,"1d":86400};
function kolkataDate(time,withDate=true){
 const ms=typeof time==="number"?time*1000:time&&typeof time==="object"?Date.UTC(time.year,time.month-1,time.day):NaN;
 if(!Number.isFinite(ms))return "";
 return new Intl.DateTimeFormat("en-IN",{timeZone:"Asia/Kolkata",...(withDate?{day:"2-digit",month:"short"}:{}),hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(ms));
}

function candleOpenTime(row,timeframe=activeTf){const raw=row?.raw_metadata?.candle_open;const parsed=raw?Date.parse(raw):NaN;const observed=Date.parse(row?.observed_at);const ms=Number.isFinite(parsed)?parsed:(Number.isFinite(observed)?observed-(tfSeconds[timeframe]||60)*1000:NaN);return Number.isFinite(ms)?Math.floor(ms/1000):NaN;}
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function setPill(text,state="muted"){$("connection-pill").textContent=text;$("connection-pill").className="pill "+state;}
function authMessage(text,error=false){$("auth-message").textContent=text;$("auth-message").style.color=error?"var(--red)":"var(--amber)";}
function addMessage(role,title,text){document.querySelector(".welcome-state")?.remove();const el=document.createElement("div");el.className="chat-message "+role;const b=document.createElement("b");b.textContent=title;const p=document.createElement("p");p.textContent=text;el.append(b,p);$("chat-log").appendChild(el);$("chat-log").scrollTop=$("chat-log").scrollHeight;return el;}
function setChartMessage(html){$("chart-empty").style.display="grid";$("chart-empty").innerHTML=html;}
function showAuth(){$("auth-view").classList.remove("hidden");$("workspace").classList.add("hidden");$("signout").classList.add("hidden");setPill("SIGNED OUT");}
function subscribeMarketData(){
  if(marketDataChannel){supabase.removeChannel(marketDataChannel);marketDataChannel=null;}
  pendingRealtimeRow=null;
  if(!currentSession)return;
  const symbol=selectedSymbol();
  marketDataChannel=supabase.channel("zentrix-market-"+symbol)
    .on("postgres_changes",{event:"*",schema:"public",table:"market_data",filter:"instrument_symbol=eq."+symbol},payload=>{
      if(payload.new?.timeframe!==activeTf||payload.new?.instrument_symbol!==selectedSymbol())return;
      const incoming=payload.new;
      if(!pendingRealtimeRow||Date.parse(incoming.observed_at)>Date.parse(pendingRealtimeRow.observed_at))pendingRealtimeRow=incoming;
      if(realtimeReloadTimer)clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer=setTimeout(()=>{
        const newest=pendingRealtimeRow;pendingRealtimeRow=null;
        if(latestAnalysis)latestAnalysis.stale=true;
        try{applyRealtimeCandle(newest);chart?.timeScale().scrollToRealTime();}
        catch(_){loadChart();}
        const status=$("chart-overlay-status");if(status)status.textContent="New candle received · saved marks retained as reference; re-analyse to refresh";
      },100);
    }).subscribe(status=>{if(status==="CHANNEL_ERROR"||status==="TIMED_OUT"){$("feed-label").textContent="LIVE UPDATES DISCONNECTED";}});
}
function showWorkspace(session){currentSession=session;$("auth-view").classList.add("hidden");$("workspace").classList.remove("hidden");$("signout").classList.remove("hidden");setPill("AUTHENTICATED","good");initChart();loadChart().then(()=>loadLatestAnalysis(selectedSymbol()));subscribeMarketData();loadFeedStatus().then(()=>syncMarket(selectedSymbol(),"initial"));}


$("auth-form").addEventListener("submit",async e=>{e.preventDefault();if(busy)return;busy=true;$("auth-submit").disabled=true;try{const email=$("email").value.trim(),password=$("password").value;const r=await supabase.auth.signInWithPassword({email,password});if(r.error)throw r.error;showWorkspace(r.data.session);}catch(err){authMessage(err.message||"Authentication failed.",true);}finally{busy=false;$("auth-submit").disabled=false;$("auth-submit").textContent="Sign in";}});
$("signout").addEventListener("click",async()=>{if(marketDataChannel){await supabase.removeChannel(marketDataChannel);marketDataChannel=null;}await supabase.auth.signOut();currentSession=null;showAuth();});
function selectedSymbol(){return $("symbol").value;}
function initChart(){
  if(chart)return;
  if(!window.LightweightCharts){setChartMessage("Chart engine did not load.<br><small>Check your connection and reload Zentrix.</small>");return;}
  const host=$("chart");if(!host||host.clientWidth<10)return;
  chart=LightweightCharts.createChart(host,{width:host.clientWidth,height:host.clientHeight,layout:{background:{type:"solid",color:"#080d12"},textColor:"#8794a6",fontFamily:"DM Mono, monospace",fontSize:10},grid:{vertLines:{color:"#111b26",style:1},horzLines:{color:"#111b26",style:1}},rightPriceScale:{borderColor:"#263342",autoScale:true,scaleMargins:{top:.08,bottom:.12}},timeScale:{borderColor:"#263342",timeVisible:true,secondsVisible:false,rightOffset:8,barSpacing:8,minBarSpacing:3,tickMarkFormatter:(time)=>kolkataDate(time,activeTf==="4h"||activeTf==="1d")},localization:{timeFormatter:(time)=>kolkataDate(time,true)},crosshair:{mode:0,vertLine:{color:"#66788b",width:1,style:2,labelBackgroundColor:"#263647"},horzLine:{color:"#66788b",width:1,style:2,labelBackgroundColor:"#263647"}},handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:true},handleScale:{axisPressedMouseMove:true,mouseWheel:true,pinch:true}});
  candleSeries=chart.addCandlestickSeries({upColor:"#a7d7b2",downColor:"#df8f91",borderUpColor:"#a7d7b2",borderDownColor:"#df8f91",wickUpColor:"#a7d7b2",wickDownColor:"#df8f91",lastValueVisible:true,priceLineVisible:true,priceLineColor:"#8295a8",priceLineStyle:2});
  overlayCanvas=document.createElement("canvas");overlayCanvas.style.cssText="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5";host.appendChild(overlayCanvas);overlayCtx=overlayCanvas.getContext("2d");
  chart.timeScale().subscribeVisibleLogicalRangeChange(()=>drawChartOverlays());
  if("ResizeObserver" in window){chartResizeObserver=new ResizeObserver(()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});chartResizeObserver.observe(host);}
  window.addEventListener("resize",()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});
}
function applyRealtimeCandle(row){
  if(!row||!candleSeries||row.instrument_symbol!==selectedSymbol()||row.timeframe!==activeTf)return;
  const time=candleOpenTime(row,row.timeframe);
  const values=[row.open_price,row.high_price,row.low_price,row.close_price].map(Number);
  if(!Number.isFinite(time)||values.some(v=>!Number.isFinite(v)))return;
  candleSeries.update({time,open:values[0],high:values[1],low:values[2],close:values[3]});
  $("chart-price").textContent=values[3].toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date(row.observed_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  if(latestAnalysis)latestAnalysis.stale=true;drawChartOverlays();
  const status=$("chart-overlay-status");if(status)status.textContent="New candle received · saved marks retained as reference; re-analyse to refresh";
}
async function loadChart(){
  if(!currentSession)return;
  if(!chart)initChart();
  if(!candleSeries){setChartMessage("Chart engine unavailable.<br><small>Reload the page after checking your internet connection.</small>");return;}
  const symbol=selectedSymbol();$("chart-symbol").textContent=symbol;$("chart-meta").textContent=tfLabels[activeTf]+" · Twelve Data stored candles";
  if(!chartHasData)setChartMessage("Loading stored candles…");
  const {data,error}=await supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
    .eq("instrument_symbol",symbol).eq("timeframe",activeTf)
    .order("observed_at",{ascending:false}).limit(500);
  if(error){setChartMessage("Unable to read market candles.<br><small>"+esc(error.message)+"</small>");return;}
  const seen=new Set();
  const rows=(data||[]).filter(r=>{
    const t=Math.floor(new Date(r.observed_at).getTime()/1000);
    const valid=Number.isFinite(t)&&[r.open_price,r.high_price,r.low_price,r.close_price].every(v=>v!==null&&Number.isFinite(Number(v)));
    if(!valid||seen.has(t))return false;seen.add(t);return true;
  }).reverse();
  if(!rows.length){candleSeries.setData([]);drawChartOverlays();chartHasData=false;$("chart-price").textContent="—";$("chart-time").textContent="LAST CANDLE: —";setChartMessage("No candles are stored for "+esc(symbol)+" on "+esc(activeTf)+".<br><small>Tap Sync Twelve Data to request a fresh snapshot.</small>");$("feed-label").textContent="WAITING FOR DATA";return;}
  const series=rows.map(r=>({time:candleOpenTime(r,activeTf),open:Number(r.open_price),high:Number(r.high_price),low:Number(r.low_price),close:Number(r.close_price)})).filter(b=>Number.isFinite(b.time));
  candleSeries.setData(series);
  drawChartOverlays();
  if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==activeTf)chart.timeScale().fitContent();
  chartHasData=true;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=activeTf;drawChartOverlays();
  const last=rows[rows.length-1],received=last.received_at?new Date(last.received_at):null;
  $("chart-price").textContent=Number(last.close_price).toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date(last.observed_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  $("chart-empty").style.display="none";
  const age=Date.now()-new Date(last.observed_at).getTime();
  const candleFreshness=age>=0&&age<120000?"FRESH":age>=0&&age<600000?"AGING":"STALE";
  const freshness=candleFreshness;
  $("chart-meta").textContent=tfLabels[activeTf]+" · "+rows.length+" candles · "+freshness;
  $("feed-label").textContent=priceSourceTrusted?"DATA LINK CONNECTED · PERSONAL USE":"DATA LINK · REFERENCE ONLY";
  $("feed-detail").textContent="Twelve Data · "+freshness.toLowerCase()+" candle ("+Math.max(0,Math.round(age/1000))+"s old). Received "+(received&&!isNaN(received)?received.toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}):"timestamp unavailable")+". Personal/internal use only. REST snapshots, not tick streaming.";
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
async function loadLatestAnalysis(symbol=selectedSymbol()){
  if(!currentSession)return;
  const {data:rows,error}=await supabase.from("analysis_runs")
    .select("instrument_symbol,decision,grade,health_score,data_quality,analysis,created_at")
    .eq("instrument_symbol",symbol).order("created_at",{ascending:false}).limit(20);
  if(error){console.warn("Saved chart analysis could not be restored",error.message);return;}
  const data=(rows||[]).find(row=>row.analysis?.timeframes&&Object.keys(row.analysis.timeframes).length>0);
  if(!data){latestAnalysis=null;drawChartOverlays();return;}
  latestAnalysis={
    symbol:data.instrument_symbol,decision:data.decision,grade:data.grade,score:data.health_score,
    data_quality:data.data_quality,analysis:data.analysis,created_at:data.created_at,stale:true
  };
  drawChartOverlays();
}
async function loadFeedStatus(){
  const {data,error}=await supabase.functions.invoke("zentrix-status",{method:"GET"});
  if(error){
    priceSourceTrusted=false;
    $("feed-label").textContent="STATUS CHECK FAILED";
    $("feed-pill").textContent="STATUS UNAVAILABLE";$("feed-pill").className="pill warn";
    $("feed-detail").textContent="ZENTRIX could not retrieve provider status. Existing chart data is not automatically considered fresh.";
    return;
  }
  const providers=data?.providers||[];
  const source=providers.find(p=>p.data_category==="price"&&p.provider==="Twelve Data");
  const successAt=source?.last_success_at?Date.parse(source.last_success_at):NaN;
  const successAge=Number.isFinite(successAt)?Date.now()-successAt:Infinity;
  const recent=source?.status==="connected"&&successAge>=0&&successAge<=10*60*1000;
  priceSourceTrusted=Boolean(recent&&source?.terms_verified===true);
  const ready=priceSourceTrusted;
  $("feed-pill").textContent=ready?"CONNECTED · PERSONAL USE":source?.status==="connected"?"CONNECTED · SYNC AGED":"NOT CONNECTED";
  $("feed-pill").className="pill "+(ready?"good":source?.status==="connected"?"warn":"bad");
  $("feed-label").textContent=ready?"DATA LINK CONNECTED · PERSONAL USE":source?.status==="connected"?"DATA LINK CONNECTED · SYNC AGED":"DATA LINK NOT CONNECTED";
  $("feed-detail").textContent=ready
    ?"Twelve Data Basic · personal/internal use only. This private owner-only workspace is permitted for your own chart and analysis. Not licensed for public display, other users, client access or commercial redistribution. Data arrives as periodic REST snapshots, not a tick-by-tick stream. Candle freshness is shown above the chart."
    :source?.status==="connected"
      ?"Provider is connected, but the last successful sync is older than 10 minutes. Stored candles remain reference data until refreshed."
      :"Twelve Data is not currently confirming a connected price feed. No synthetic prices or candles will be shown.";
  drawChartOverlays();
}

$("symbol").addEventListener("change",async()=>{chartHasData=false;latestAnalysis=null;if($("calc-symbol")){$("calc-symbol").value=selectedSymbol();updateCalcSpec();calculatePosition();}subscribeMarketData();await loadChart();await loadLatestAnalysis(selectedSymbol());await syncMarket(selectedSymbol(),"symbol-change",activeTf);});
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

function currentTimeframeDrawings(){return latestAnalysis&&latestAnalysis.symbol===selectedSymbol()?(latestAnalysis.analysis?.timeframes?.[activeTf]?.drawings||[]):[];}
function drawChartOverlays(){
 if(!overlayCanvas||!overlayCtx||!chart||!candleSeries||!chartHasData)return;
 const host=$("chart"),w=host.clientWidth,h=host.clientHeight,dpr=window.devicePixelRatio||1;if(w<10||h<10)return;
 overlayCanvas.width=Math.round(w*dpr);overlayCanvas.height=Math.round(h*dpr);overlayCanvas.style.width=w+"px";overlayCanvas.style.height=h+"px";
 const c=overlayCtx;c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,w,h);
 const status=$("chart-overlay-status");if(!overlaysEnabled){if(status)status.textContent="AI DRAWINGS · HIDDEN BY CHAT COMMAND";return;}
 const items=currentTimeframeDrawings(),ts=chart.timeScale(),visible=ts.getVisibleRange(),pw=typeof ts.width==="function"?ts.width():w-65;
 if(!items.length){if(status)status.textContent=latestAnalysis?"AI DRAWINGS · NO MARKS ON "+activeTf.toUpperCase():"AI DRAWINGS · RUN ANALYSIS TO GENERATE";return;}
 const xTime=t=>{const x=ts.timeToCoordinate(t);if(x!==null&&x!==undefined)return x;if(visible&&t<visible.from)return 0;if(visible&&t>visible.to)return pw;return null;};
 const col=d=>d.direction==="buy"?"#d7c08e":d.direction==="sell"?"#d58e91":"#a8b6c7";
 const tag=(s,x,y,color)=>{c.font="10px 'DM Mono',monospace";const tw=c.measureText(s).width+8,xx=Math.max(2,Math.min(pw-tw,x)),yy=Math.max(12,Math.min(h-4,y));c.fillStyle="#050805dd";c.fillRect(xx,yy-11,tw,15);c.fillStyle=color;c.fillText(s,xx+4,yy);};
 c.save();c.lineWidth=1;
 for(const d of items){
  const t=d.type,cl=col(d),dir=d.direction;
  if(overlayFilter==="fvg"&&t!=="fvg"||overlayFilter==="order_block"&&t!=="order_block"||overlayFilter==="bullish_order_block"&&!(t==="order_block"&&dir==="buy")||overlayFilter==="bearish_order_block"&&!(t==="order_block"&&dir==="sell")||overlayFilter==="liquidity"&&t!=="liquidity"||overlayFilter==="inducement"&&t!=="inducement"||overlayFilter==="premium_discount"&&t!=="premium_zone"&&t!=="discount_zone"||overlayFilter==="events"&&t!=="event"||overlayFilter==="not_order_block"&&t==="order_block"||overlayFilter==="not_fvg"&&t==="fvg"||overlayFilter==="not_liquidity"&&t==="liquidity")continue;
  if(t==="fvg"||t==="order_block"||t==="premium_zone"||t==="discount_zone"){
   const x1=xTime(Number(d.startTime)),x2=xTime(Number(d.endTime)),y1=candleSeries.priceToCoordinate(Number(d.priceHigh)),y2=candleSeries.priceToCoordinate(Number(d.priceLow));if(x1===null||y1===null||y2===null)continue;
   const left=Math.max(0,x1),right=x2===null?pw:Math.min(pw,x2),top=Math.min(y1,y2),hh=Math.max(2,Math.abs(y2-y1));
   c.fillStyle=dir==="buy"?"#d7c08e18":"#d58e9118";c.fillRect(left,top,Math.max(2,right-left),hh);c.strokeStyle=cl;c.setLineDash(t==="fvg"?[4,3]:[7,3]);c.strokeRect(left,top,Math.max(2,right-left),hh);c.setLineDash([]);tag((d.label||t)+" · "+(d.status||"active"),left+3,top+12,cl);
  }else if(t==="liquidity"||t==="range"||t==="inducement"){
   const y=candleSeries.priceToCoordinate(Number(d.price));if(y===null)continue;const x=xTime(Number(d.startTime));c.beginPath();c.strokeStyle=cl;c.globalAlpha=t==="range"?.65:.9;c.setLineDash(t==="inducement"?[3,5]:t==="liquidity"?[2,4]:[7,4]);c.moveTo(x===null?0:Math.max(0,x),y);c.lineTo(pw,y);c.stroke();c.setLineDash([]);c.globalAlpha=1;tag((d.label||t)+" · "+Number(d.price).toLocaleString("en-US",{maximumFractionDigits:3}),Math.max(2,(x||0)+3),y-3,cl);
  }else if(t==="event"){
   const x=ts.timeToCoordinate(Number(d.time)),y=candleSeries.priceToCoordinate(Number(d.price));if(x===null||y===null)continue;c.fillStyle=cl;c.beginPath();c.moveTo(x,y);c.lineTo(x-5,y+(dir==="buy"?9:-9));c.lineTo(x+5,y+(dir==="buy"?9:-9));c.closePath();c.fill();tag(d.label||d.event||"EVENT",x+7,y+(dir==="buy"?-4:14),cl);
  }
 }
 c.restore();if(status)status.textContent="AI DRAWINGS · "+activeTf.toUpperCase()+" · "+items.length+" MARKS · "+(latestAnalysis?.stale?"REFERENCE":"CURRENT");
}
function overlayFollowup(prompt){
 const p=String(prompt||"").toLowerCase(),show=/\b(show|draw|mark|display)\b/.test(p),why=/\b(why|explain|what does|what is the reason)\b/.test(p),hide=/\b(hide|remove|clear|turn off)\b/.test(p);
 const ob=/\b(order block|ob)\b/.test(p),fvg=/\b(fvg|fair value gap)\b/.test(p),liq=/\b(liquidity|swing high|swing low)\b/.test(p),ind=/\binducement\b/.test(p),pd=/\b(premium|discount|equilibrium)\b/.test(p),ev=/\b(bos|choch|mss|sweep|structure)\b/.test(p),bear=/\b(bearish|sell)\b/.test(p),bull=/\b(bullish|buy)\b/.test(p);
 if(!(show||why||hide)||!(ob||fvg||liq||ind||pd||ev||/\ball\b/.test(p)))return false;
 if(hide){overlayFilter=ob?"not_order_block":fvg?"not_fvg":liq?"not_liquidity":"all";if(!ob&&!fvg&&!liq)overlaysEnabled=false;drawChartOverlays();addMessage("assistant","ZENTRIX",ob?"Order blocks hidden.":fvg?"FVGs hidden.":liq?"Liquidity lines hidden.":"All chart drawings hidden.");return true;}
 overlaysEnabled=true;overlayFilter=/\ball\b/.test(p)?"all":ob?(bear?"bearish_order_block":bull?"bullish_order_block":"order_block"):fvg?"fvg":liq?"liquidity":ind?"inducement":pd?"premium_discount":"events";drawChartOverlays();
 const matches=currentTimeframeDrawings().filter(d=>overlayFilter==="all"?true:overlayFilter==="bearish_order_block"?d.type==="order_block"&&d.direction==="sell":overlayFilter==="bullish_order_block"?d.type==="order_block"&&d.direction==="buy":overlayFilter==="events"?d.type==="event":overlayFilter==="premium_discount"?(d.type==="premium_zone"||d.type==="discount_zone"):d.type===overlayFilter);
 if(why){const lines=matches.slice(0,5).map(d=>(d.label||d.type)+(Number.isFinite(Number(d.priceLow))?" "+d.priceLow+"–"+d.priceHigh:Number.isFinite(Number(d.price))?" at "+d.price:"")+": "+(d.evidence||"No stored evidence.")+" Status: "+(d.status||"unknown")+".");addMessage("assistant","ZENTRIX",lines.length?lines.join("\n\n"):"No matching active structure was marked on "+activeTf+". I will not invent one.");}
 else addMessage("assistant","ZENTRIX",matches.length?"Showing "+matches.length+" matching drawing(s) on "+activeTf+".":"No matching active drawing was detected on "+activeTf+".");
 return true;
}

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
  const recentSync=lastSuccess&&Number.isFinite(lastSuccess.getTime())&&Date.now()-lastSuccess.getTime()>=0&&Date.now()-lastSuccess.getTime()<=10*60*1000;
  const fresh=!candleError&&source?.status==="connected"&&source?.terms_verified===true&&recentSync&&lastCandle&&Number.isFinite(ageMs)&&ageMs>=0&&ageMs<=maxAge&&candle.quality_status==="valid"&&!candle.is_delayed;
  const time=d=>d&&!isNaN(d)?d.toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
  if(fresh)return "Yes. I can read the latest verified "+symbol+" "+activeTf+" candle, timestamped "+time(lastCandle)+". The feed uses periodic Twelve Data snapshots, not tick-by-tick streaming.";
  const reason=source?.terms_verified!==true
    ?"The source terms are not approved for trade decisions in this app's current distribution."
    :String(source?.last_error_summary||"").toLowerCase().includes("credit")||String(source?.last_error_summary||"").toLowerCase().includes("limit")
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
  if(overlayFollowup(prompt)){busy=false;$("send-analysis").disabled=false;return;}
  const wait=addMessage("assistant","ZENTRIX",marketMode?"I’m checking the latest market data and structure.":feedProbeQuestion?"I’m checking the separate BiQuote feed.":"");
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
    if(marketMode){latestAnalysis={...data,stale:false};drawChartOverlays();}
    const aiText=String(data.analyst_response||"").trim();
    const heading=safeDecision==="WATCH"?"POTENTIAL SETUP":safeDecision==="INSUFFICIENT_DATA"?"ANALYSIS UNAVAILABLE":"NO TRADE";
    wait.querySelector("p").textContent=aiText ? (marketMode ? formatAnalystResponse(aiText,symbol,prompt) : aiText) : renderAnalysis(data);
    if(marketMode&&data.ai_status&&data.ai_status!=="available")wait.querySelector("p").textContent+="\n\nAI explanation service: "+(data.ai_status==="not_configured"?"not configured; deterministic chart analysis is shown.":"temporarily unavailable; deterministic chart analysis is shown.");
  }catch(err){wait.querySelector("p").textContent="NO TRADE — request failed safely: "+(err.message||"Unknown error");}
  finally{busy=false;$("send-analysis").disabled=false;}
}
$("chat-form").addEventListener("submit",e=>{e.preventDefault();const p=$("prompt").value.trim();if(!p)return;$("prompt").value="";runAnalysis(p);});
$("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("chat-form").requestSubmit();}});

const calcDefaults={
 XAUUSD:{contract:100,pip:0.01,step:0.01,min:0.01,quote:"USD",note:"Common XAUUSD example: 1 standard lot = 100 troy ounces and 0.01 price movement = 1 pip. Broker contract and point conventions vary."},
 EURUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"Common FX example: 1 standard lot = 100,000 base units; pip size 0.0001. Verify your broker's contract."},
 GBPUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"Common FX example: 1 standard lot = 100,000 base units; pip size 0.0001. Verify your broker's contract."},
 USDJPY:{contract:100000,pip:0.01,step:0.01,min:0.01,quote:"JPY",note:"Common USDJPY example: 1 standard lot = 100,000 base units; pip size 0.01. Set the JPY-to-account conversion rate."},
 XAGUSD:{contract:5000,pip:0.001,step:0.01,min:0.01,quote:"USD",note:"Illustrative silver CFD defaults only. Contract size and point convention vary significantly by broker; verify before calculating."},
 BTCUSD:{contract:1,pip:1,step:0.001,min:0.001,quote:"USD",note:"Illustrative crypto contract only. Broker contract size, lot step and minimum volume must be confirmed."},
 ETHUSD:{contract:1,pip:0.1,step:0.001,min:0.001,quote:"USD",note:"Illustrative crypto contract only. Broker contract size, lot step and minimum volume must be confirmed."}
};
const calcIds=["balance","currency","leverage","risk","symbol","direction","entry","stop","target","contract","pip","step","minlot","conversion","existing-margin","spread","slippage","commission"];
const calcVal=id=>$("calc-"+id)?.value??"";
const calcNum=id=>Number(calcVal(id));
const money=(v,c)=>Number.isFinite(v)?new Intl.NumberFormat("en-IN",{style:"currency",currency:c,maximumFractionDigits:2}).format(v):"—";
const fmt=(v,n=2)=>Number.isFinite(v)?v.toLocaleString("en-IN",{maximumFractionDigits:n}):"—";
function updateCalcConversion(){
 const d=calcDefaults[calcVal("symbol")];if(!d)return;
 const currency=calcVal("currency");$("calc-conversion").value=currency===d.quote?"1":"";
}
function updateCalcSpec(){
 const sym=calcVal("symbol"),d=calcDefaults[sym];if(!d)return;
 $("calc-contract").value=d.contract;$("calc-pip").value=d.pip;$("calc-step").value=d.step;$("calc-minlot").value=d.min;
 updateCalcConversion();
 $("calc-spec-note").textContent=d.note+" Quote currency: "+d.quote+". Enter how many account-currency units equal 1 "+d.quote+" in the conversion field when currencies differ.";
}
function calculatePosition(){
 const currency=calcVal("currency"),sym=calcVal("symbol"),spec=calcDefaults[sym],direction=calcVal("direction"),balance=calcNum("balance"),riskPct=calcNum("risk"),entry=calcNum("entry"),stop=calcNum("stop"),target=calcNum("target"),contract=calcNum("contract"),pip=calcNum("pip"),step=calcNum("step"),minLot=calcNum("minlot"),conversion=calcNum("conversion"),leverage=calcNum("leverage"),existingMargin=calcNum("existing-margin"),spread=calcNum("spread"),slippage=calcNum("slippage"),commission=calcNum("commission");
 const status=$("calc-status"),stopOnCorrectSide=direction==="buy"?stop<entry:stop>entry,targetOnCorrectSide=direction==="buy"?target>entry:target<entry,validBase=balance>0&&riskPct>0&&riskPct<=100&&entry>0&&stop>0&&stopOnCorrectSide&&contract>0&&pip>0&&step>0&&minLot>=0&&conversion>0&&leverage>0&&existingMargin>=0&&spread>=0&&slippage>=0&&commission>=0;
 const quote=spec?.quote||"quote";
 if(!validBase){
  status.textContent="CHECK INPUTS";status.className="pill warn";
  ["lots","units","risk-amount","risk-pct","stop-pips","pip-value","margin","margin-pct","profit","rr","total-loss","target-pips","free-margin","margin-level"].forEach(id=>{$("calc-"+id).textContent="—";});
  $("calc-spec-status").textContent=entry>0&&stop>0&&!stopOnCorrectSide?(direction==="buy"?"BUY stop-loss must be below entry":"SELL stop-loss must be above entry"):"Complete valid levels and broker specs";return;
 }
 const stopPips=Math.abs(entry-stop)/pip,targetPips=target>0&&targetOnCorrectSide?Math.abs(target-entry)/pip:NaN;
 const pipValuePerLot=contract*pip*conversion,costPips=spread+slippage;
 const lossPerLot=stopPips*pipValuePerLot+costPips*pipValuePerLot+commission;
 const riskCash=balance*riskPct/100,rawLots=lossPerLot>0?riskCash/lossPerLot:0;
 const lots=Math.floor((rawLots+1e-10)/step)*step,roundedLots=Number(lots.toFixed(8));
 const actualLoss=roundedLots*lossPerLot,units=roundedLots*contract;
 const margin=roundedLots*contract*entry*conversion/leverage,totalUsedMargin=existingMargin+margin,freeMargin=balance-totalUsedMargin,marginLevel=totalUsedMargin>0?balance/totalUsedMargin*100:Infinity;
 const targetGross=Number.isFinite(targetPips)?targetPips*pipValuePerLot*roundedLots:NaN;
 const targetNet=Number.isFinite(targetGross)?targetGross-costPips*pipValuePerLot*roundedLots-commission*roundedLots:NaN;
 const rr=actualLoss>0&&Number.isFinite(targetNet)?targetNet/actualLoss:NaN,riskActual=balance>0?actualLoss/balance*100:NaN;
 const tooSmall=roundedLots<minLot;
 status.textContent=tooSmall?"BELOW MINIMUM LOT":freeMargin<0?"MARGIN EXCEEDS BALANCE":target>0&&!targetOnCorrectSide?"CHECK TARGET SIDE":"CALCULATED";
 status.className="pill "+(tooSmall||freeMargin<0?"bad":target>0&&!targetOnCorrectSide?"warn":"good");
 $("calc-lots").textContent=tooSmall?"NO VALID LOT":fmt(roundedLots,4);
 $("calc-units").textContent="Units / contracts "+fmt(units,4);
 $("calc-risk-amount").textContent=money(actualLoss,currency);
 $("calc-risk-pct").textContent=fmt(riskActual,2)+"% of balance · target "+money(riskCash,currency);
 $("calc-stop-pips").textContent=fmt(stopPips,1);
 $("calc-pip-value").textContent=money(pipValuePerLot,currency);
 $("calc-margin").textContent=money(margin,currency);
 $("calc-margin-pct").textContent=fmt(margin/balance*100,2)+"% of balance · "+fmt(leverage,0)+"× leverage";
 $("calc-profit").textContent=Number.isFinite(targetNet)?money(targetNet,currency):target>0?"Invalid target side":"Add target price";
 $("calc-rr").textContent=Number.isFinite(rr)?"Net reward / risk "+fmt(rr,2)+"R":"Reward / risk —";
 $("calc-total-loss").textContent=money(actualLoss,currency);
 $("calc-target-pips").textContent=Number.isFinite(targetPips)?fmt(targetPips,1)+" pips / points":"—";
 $("calc-free-margin").textContent=money(freeMargin,currency);
 $("calc-margin-level").textContent=Number.isFinite(marginLevel)?fmt(marginLevel,1)+"%":"—";
 $("calc-spec-status").textContent=!stopOnCorrectSide?(direction==="buy"?"BUY stop-loss must be below entry":"SELL stop-loss must be above entry"):target>0&&!targetOnCorrectSide?(direction==="buy"?"BUY target must be above entry":"SELL target must be below entry"):currency===quote?"Quote conversion 1:1 · verify broker specs":"Manual FX conversion used · verify live conversion";
 if(tooSmall)$("calc-spec-status").textContent="Calculated size is below broker minimum lot";
 if(freeMargin<0)$("calc-spec-status").textContent="Estimated margin exceeds account balance";
}
calcIds.forEach(id=>$("calc-"+id)?.addEventListener("input",calculatePosition));
$("calc-symbol")?.addEventListener("change",()=>{updateCalcSpec();calculatePosition();});
$("calc-currency")?.addEventListener("change",()=>{updateCalcConversion();calculatePosition();});
$("calc-use-price")?.addEventListener("click",()=>{
 const raw=$("chart-price")?.textContent?.replace(/,/g,""),price=Number(raw);
 if(Number.isFinite(price)&&price>0){$("calc-symbol").value=selectedSymbol();updateCalcSpec();$("calc-entry").value=price;calculatePosition();}
});
updateCalcSpec();calculatePosition();

supabase.auth.onAuthStateChange((_event,session)=>{if(session&&!currentSession)showWorkspace(session);else if(!session&&currentSession){currentSession=null;showAuth();}});
const {data:{session}}=await supabase.auth.getSession();if(session)showWorkspace(session);else showAuth();

// Suggested prompts are shortcuts into the same verified analysis workflow.
document.querySelectorAll("[data-prompt]").forEach(button=>button.addEventListener("click",()=>{ $("prompt").value=button.dataset.prompt; $("chat-form").requestSubmit(); }));


