import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";
import {
  TIMEFRAME_ORDER,
  TIMEFRAME_SECONDS,
  TIMEFRAME_MAX_AGE_MS,
  analyzeTimeframe,
  analyzeMultiTimeframe,
  formatPrice,
} from "./analysis-engine.js";
import {
  DEFAULT_ENABLED_LAYERS,
  renderOverlays,
  snapTimestampToBar,
} from "./drawing-engine.js";
import {
  SETUP_STATUS_META,
  createSetupRecord,
  evaluateSetupAgainstCandle,
  transitionSetup,
  addSetupDeduplicated,
  setupToChartDrawing,
} from "./setup-tracker.js";
import { createMultiChartManager } from "./multi-chart.js";
import {
  validateClosedCandles,
  buildMarketDataSnapshot,
  assertDataConsistency,
  buildCompactAIContext,
  buildSnapshotAnalysisPayload,
} from "./market-data-contract.js";
import {
  classifyUserIntent,
  executeChartAction,
} from "./chart-actions.js";
import {
  resolveProviderRoute,
  fetchBinanceCandles,
  buildBinanceKlineStreamUrl,
} from "./provider-router.js";

const $ = id => document.getElementById(id);
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});
let authMode="signin", busy=false, chart=null, candleSeries=null, activeTf="1m", currentSession=null, voiceReplyPending=false, activeRecognition=null;
let activeConversationId=null, chatConversations=[], chatSaveTimer=null, chatRestoreInProgress=false;
let aiOverlaySelection=[],aiStructureDrawings=[],aiActionDrawings=[],userDrawings=[],activeDrawTool=null,drawingDraft=null,selectedUserDrawingId=null,dragState=null,drawIdCounter=0;
let chartResizeObserver=null, lastSyncAt=0, lastSyncAttemptAt=0, syncBlockedUntil=0, syncInFlight=null, chartHasData=false, overlayCanvas=null, overlayCtx=null, overlaysEnabled=true, overlayFilter="all", latestAnalysis=null, priceSourceTrusted=false, marketDataChannel=null, realtimeReloadTimer=null, pendingRealtimeRow=null, activeChartProvider="Twelve Data";
let liveMarketSocket=null,liveReconnectTimer=null,liveReconnectAttempt=0,liveStreamSymbol=null,liveStreamBlocked=false,liveLastTickAt=0,liveServerOffsetMs=0,liveCandle=null,liveCandlePartial=true,liveStreamGeneration=0,liveChartContext=null,liveStreamConnectedAtMs=0;
let enabledLayers=new Set(DEFAULT_ENABLED_LAYERS), currentBars=[], activeSnapshot=null, localMtfAnalysis=null, lastHitBoxes=[], lastRenderedIds=new Set(), hoveredDrawingId=null, chartLoadGeneration=0;
let cursorState=null, pinnedCursor=null, multiChart=null, setupFilter="all", plottedSetupDrawings=[], mtfBarsCache={};
const tfLabels={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","30m":"30 minutes","1h":"1 hour","4h":"4 hours","1d":"1 day"};
const tfSeconds={...TIMEFRAME_SECONDS};
const tfMaxAgeMs={...TIMEFRAME_MAX_AGE_MS};
function kolkataDate(time,withDate=true){
 const ms=typeof time==="number"?time*1000:time&&typeof time==="object"?Date.UTC(time.year,time.month-1,time.day):NaN;
 if(!Number.isFinite(ms))return "";
 return new Intl.DateTimeFormat("en-IN",{timeZone:"Asia/Kolkata",...(withDate?{day:"2-digit",month:"short"}:{}),hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(ms));
}

function candleOpenTime(row,timeframe=activeTf){const raw=row?.raw_metadata?.candle_open;const parsed=raw?Date.parse(raw):NaN;const observed=Date.parse(row?.observed_at);const ms=Number.isFinite(parsed)?parsed:(Number.isFinite(observed)?observed-(tfSeconds[timeframe]||60)*1000:NaN);return Number.isFinite(ms)?Math.floor(ms/1000):NaN;}
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function setPill(text,state="muted"){$("connection-pill").textContent=text;$("connection-pill").className="pill "+state;}
function authMessage(text,error=false){$("auth-message").textContent=text;$("auth-message").style.color=error?"var(--red)":"var(--amber)";}
function formatMessageHtml(text){
 const lines=String(text??"").replace(/\\n/g,"\n").replace(/\r/g,"").split("\n");
 const out=[];let list=null,paragraph=[];
 const flush=()=>{if(paragraph.length){out.push("<p>"+paragraph.map(esc).join(" ")+"</p>");paragraph=[];}};
 const close=()=>{if(list){out.push("</"+list+">");list=null;}};
 for(const raw of lines){
  const line=raw.trim().replace(/^#{1,3}\s+/,"").replace(/\*\*(.*?)\*\*/g,"$1");if(!line){flush();close();continue;}
  const bullet=line.match(/^(?:[-•▪]|\*)\s+(.+)$/),numbered=line.match(/^\d+[.)]\s+(.+)$/);
  if(bullet||numbered){flush();const type=numbered?"ol":"ul";if(list!==type){close();out.push("<"+type+">");list=type;}out.push("<li>"+esc((bullet||numbered)[1])+"</li>");continue;}
  const heading=line.match(/^([A-Z][A-Z0-9 /&·()_-]{2,48})\s*:?$/);
  const label=line.match(/^(Decision|Market bias|Market structure|What price is doing|Setup quality|Data quality|Data|Why|Evidence|Entry|Stop[- ]loss|Take[- ]profit|Targets?|Invalidation|What's missing|What is missing|Next safe action|Risk|Timeframe view)\s*(?::|—|–)\s*(.*)$/i);
  if(heading){flush();close();out.push("<h4>"+esc(line.replace(/:$/,""))+"</h4>");continue;}
  if(label){flush();close();out.push("<p class='message-labeled'><strong>"+esc(label[1])+":</strong>"+(label[2]?" "+esc(label[2]):"")+"</p>");continue;}
  paragraph.push(line);
 }
 flush();close();return out.join("")||"<p>No response content was returned.</p>";
}
function setAnalysisStage(text,loading=false){const stage=$("analysis-stage");if(!stage)return;stage.textContent=text;stage.classList.toggle("is-working",loading);stage.setAttribute("aria-live","polite");}
const ZENTRIX_DEFAULT_AI_MODEL="moonshotai/kimi-k3.1-pro";
const ZENTRIX_AI_MODELS={"qwen/qwen3.8-max:free":"Qwen3.8 Max Free","moonshotai/kimi-k3.1-pro":"Kimi K3.1 Pro"};
function selectedAIChoice(){
 const select=$("ai-choice");const raw=select?.value||"";
 const split=raw.indexOf("|");
 if(split>0)return {provider:raw.slice(0,split),model:raw.slice(split+1)};
 let provider="openrouter",model=ZENTRIX_DEFAULT_AI_MODEL;
 try{model=localStorage.getItem("zentrix_openrouter_model")||model;}catch(_){}
 return {provider,model};
}
function selectedAIProvider(){return "openrouter";}
function selectedAIModel(){return selectedOpenRouterModel();}
function selectedOpenRouterModel(){const c=selectedAIChoice();return c.provider==="openrouter"&&Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,c.model)?c.model:ZENTRIX_DEFAULT_AI_MODEL;}
function selectedAIModelName(){const model=selectedOpenRouterModel();return ZENTRIX_AI_MODELS[model]||model;}
function syncAIProviderUI(){
 const choice=selectedAIChoice(),select=$("ai-choice");
 if(select){const wanted=choice.provider+"|"+choice.model;if([...select.options].some(o=>o.value===wanted))select.value=wanted;}
 const label=$("model-identity");
 if(label){label.textContent=selectedAIModelName().toUpperCase();label.title="OpenRouter · selected model for the next request";}
}
function syncAIModelIdentity(){syncAIProviderUI();}
function setThinkingStep(step){
 const wrap=$("thinking-steps");if(!wrap)return;
 if(!step){wrap.classList.add("hidden");wrap.querySelectorAll("span").forEach(s=>s.classList.remove("is-active","is-done"));return;}
 wrap.classList.remove("hidden");
 const order=["data","structure","mtf","ai"],idx=order.indexOf(step);
 wrap.querySelectorAll("span").forEach(s=>{
  const k=order.indexOf(s.dataset.step);
  s.classList.toggle("is-done",k>=0&&k<idx);
  s.classList.toggle("is-active",k===idx);
 });
}
function updateAIContextPill(){
 const el=$("ai-context-pill");if(!el)return;
 const snap=multiChart?.isActive()?multiChart.getActiveSnapshot():null;
 const sym=snap?.symbol||selectedSymbol();
 const tf=snap?.timeframe||activeTf;
 const pSym=snap?.snapshot?.providerSymbol||(activeSnapshot?.symbol===sym?activeSnapshot.providerSymbol:null);
 const symLabel=pSym&&pSym!==sym?`${sym} (${pSym})`:sym;
 const px=snap?.lastPrice??Number(($("chart-price")?.textContent||"").replace(/,/g,""));
 const parts=[`${symLabel} · ${tf.toUpperCase()}`];
 if(Number.isFinite(px)&&px>0)parts.push(`Px ${formatPrice(px)}`);
 if(pinnedCursor)parts.push(`PIN ${formatPrice(pinnedCursor.price)}`);
 else if(cursorState&&Number.isFinite(cursorState.price))parts.push(`Cursor ${formatPrice(cursorState.price)}`);
 if(multiChart?.isActive())parts.push(`4-Chart P${(snap?.panelIndex??0)+1}`);
 if(userDrawings.length)parts.push(`${userDrawings.length} draw`);
 el.textContent="AI sees: "+parts.join(" · ");
}
function updateMtfMatrixUI(analysis){
 const wrap=$("mtf-matrix");if(!wrap)return;
 const frames=analysis?.timeframes||{};
 wrap.querySelectorAll("button[data-mtf]").forEach(btn=>{
  const tf=btn.dataset.mtf,f=frames[tf];
  btn.classList.toggle("is-active",tf===activeTf);
  btn.classList.remove("bull","bear","muted","stale");
  const span=btn.querySelector("span");
  if(!f||f.status!=="ok"){btn.classList.add("muted");if(span)span.textContent="—";return;}
  if(f.direction==="buy"){btn.classList.add("bull");if(span)span.textContent="▲ Bull";}
  else if(f.direction==="sell"){btn.classList.add("bear");if(span)span.textContent="▼ Bear";}
  else{btn.classList.add("muted");if(span)span.textContent="• Mix";}
  if(f.isStale)btn.classList.add("stale");
 });
 const cond=$("chart-condition-badge");
 const activeFrame=frames[activeTf];
 if(cond&&activeFrame?.marketCondition?.label){
  cond.classList.remove("hidden","good","warn","bad","muted");
  const c=activeFrame.marketCondition.condition;
  cond.classList.add(c==="trending_bullish"?"good":c==="trending_bearish"?"bad":c==="consolidating"||c==="range_bound"?"warn":"muted");
  cond.textContent=activeFrame.marketCondition.label.toUpperCase();
 }else if(cond){cond.classList.add("hidden");}
}
function buildConversationChartContext(symbol){
 const mcSnap=multiChart?.isActive()?multiChart.getActiveSnapshot():null;
 const targetSymbol=mcSnap?.symbol||symbol;
 const targetTf=mcSnap?.timeframe||activeTf;
 const targetRoute=resolveProviderRoute(targetSymbol);
 const snap=mcSnap?.snapshot
  ||(activeSnapshot&&activeSnapshot.symbol===targetSymbol&&activeSnapshot.timeframe===targetTf?activeSnapshot:null)
  ||buildMarketDataSnapshot({
   symbol:targetSymbol,timeframe:targetTf,provider:activeChartProvider,
   providerSymbol:targetRoute?.providerSymbols?.[activeChartProvider==="Binance"?"binance":activeChartProvider==="OANDA"?"oanda":"twelvedata"]||targetSymbol,
   quoteBasis:targetRoute?.quoteBasis||null,
   closedCandles:currentBars.filter(b=>b.closed!==false),formingCandle:liveCandle
  });
 const finite=(v)=>typeof v==="number"&&Number.isFinite(v)?v:null;
 const text=(v,max=120)=>typeof v==="string"?v.slice(0,max):null;
 let viewport=null;
 try{
  const vis=mcSnap?.visibleRange||(chart?.timeScale?.().getVisibleRange?.());
  const visBars=mcSnap?.bars||snap.chartCandles||[];
  if(vis&&Array.isArray(visBars)&&visBars.length){
   const inside=visBars.filter(b=>b.time>=Number(vis.from)&&b.time<=Number(vis.to));
   viewport={from:finite(Number(vis.from)),to:finite(Number(vis.to)),visible_bars:inside.length,visible_high:inside.length?Math.max(...inside.map(b=>b.high)):null,visible_low:inside.length?Math.min(...inside.map(b=>b.low)):null};
  }
 }catch(_){}
 const activeCursor=pinnedCursor||cursorState||mcSnap?.cursor||null;
 const cursorContext=activeCursor?{pinned:Boolean(pinnedCursor),symbol:text(activeCursor.symbol||targetSymbol,30),timeframe:text(activeCursor.timeframe||targetTf,10),price:finite(activeCursor.price),time:finite(activeCursor.time),time_ist:activeCursor.time?kolkataDate(activeCursor.time,true)+" IST":null,candle:activeCursor.candle?{open:finite(activeCursor.candle.open),high:finite(activeCursor.candle.high),low:finite(activeCursor.candle.low),close:finite(activeCursor.candle.close)}:null}:null;
 return buildCompactAIContext(snap,{
  layoutMode:multiChart?.isActive()?"four_chart":"single_chart",
  multiChartPanels:multiChart?.isActive()?multiChart.getAllSnapshots():null,
  activeAnalysis:localMtfAnalysis?.symbol===targetSymbol?localMtfAnalysis:null,
  serverAnalysis:latestAnalysis?.symbol===targetSymbol?latestAnalysis:null,
  viewport,
  cursor:cursorContext,
  userDrawings,
  aiActionDrawings:aiActionDrawings.filter(d=>d.symbol===targetSymbol),
 });
}
async function askOpenRouter(prompt,symbol=selectedSymbol(),onChunk=null){
 const model=selectedOpenRouterModel(),chart_context=buildConversationChartContext(symbol);
 const {data:{session}}=await supabase.auth.getSession();
 if(!session?.access_token)throw new Error("Your session expired. Please sign in again.");
 const response=await fetch(SUPABASE_URL+"/functions/v1/zentrix-analyze",{
  method:"POST",
  headers:{"Content-Type":"application/json","apikey":SUPABASE_PUBLISHABLE_KEY,"Authorization":"Bearer "+session.access_token},
  body:JSON.stringify({symbol,prompt,mode:"conversation_stream",ai_provider:"openrouter",model,chart_context})
 });
 if(!response.ok){
  let detail="OpenRouter request failed.";
  try{const body=await response.json();detail=body?.detail||body?.error||body?.message||detail;}catch(_){}
  if(/\b402\b|insufficient credits|exceed your available credits/i.test(String(detail)))detail="The OpenRouter account has insufficient credits for this request. Add credits and retry. Provider message: "+detail;
  throw new Error(detail);
 }
 if(!response.body)throw new Error("The AI provider did not return a response stream.");
 const reader=response.body.getReader(),decoder=new TextDecoder();
 let buffer="",answer="",finished=false;
 const consume=block=>{
  for(const line of block.split(/\r?\n/)){
   if(!line.startsWith("data:"))continue;
   const payload=line.slice(5).trim();
   if(!payload)continue;
   if(payload==="[DONE]"){finished=true;continue;}
   let packet;try{packet=JSON.parse(payload);}catch(_){continue;}
   const delta=packet?.choices?.[0]?.delta?.content;
   const piece=typeof delta==="string"?delta:Array.isArray(delta)?delta.map(part=>part?.text||"").join(""):"";
   if(piece){answer+=piece;if(typeof onChunk==="function")onChunk(answer,piece);}
   if(packet?.error)throw new Error(packet.error.message||"The AI provider returned an error.");
  }
 };
 while(!finished){
  const {value,done}=await reader.read();
  if(done)break;
  buffer+=decoder.decode(value,{stream:true});
  let separator;
  while((separator=/\r?\n\r?\n/.exec(buffer))){const block=buffer.slice(0,separator.index);buffer=buffer.slice(separator.index+separator[0].length);consume(block);if(finished)break;}
 }
 buffer+=decoder.decode();
 if(buffer.trim()&&!finished)consume(buffer);
 const finalAnswer=answer.trim();
 if(!finalAnswer)throw new Error("The selected AI model returned an empty response.");
 return finalAnswer;
}
function addMessage(role,title,text){
 document.querySelector(".welcome-state")?.remove();
 const el=document.createElement("div");el.className="chat-message "+role;
 el.dataset.clientMessageId=crypto.randomUUID();el.dataset.createdAt=new Date().toISOString();el.dataset.messageTitle=title;
 const b=document.createElement("b");b.textContent=title;
 const body=document.createElement("div");body.className="message-body";body.innerHTML=formatMessageHtml(text);
 el.append(b,body);$("chat-log").appendChild(el);$("chat-log").scrollTop=$("chat-log").scrollHeight;
 scheduleChatSave();return el;
}
function renderStoredMessage(row){
 const el=document.createElement("div");el.className="chat-message "+row.role;
 el.dataset.clientMessageId=row.client_message_id;el.dataset.createdAt=row.created_at;el.dataset.messageTitle=row.title||"ZENTRIX";
 const b=document.createElement("b");b.textContent=row.title||"ZENTRIX";
 const body=document.createElement("div");body.className="message-body";body.innerHTML=formatMessageHtml(row.content||"");
 el.append(b,body);$("chat-log").appendChild(el);return el;
}
function scheduleChatSave(){
 if(!activeConversationId||chatRestoreInProgress)return;
 if(chatSaveTimer)clearTimeout(chatSaveTimer);
 chatSaveTimer=setTimeout(()=>persistCurrentChat().catch(error=>console.warn("Chat history could not be saved",error?.message||error)),450);
}
async function persistCurrentChat(){
 if(!currentSession?.user?.id||!activeConversationId||chatRestoreInProgress)return;
 const conversationId=activeConversationId,userId=currentSession.user.id;
 const messages=[...document.querySelectorAll("#chat-log .chat-message")].map(el=>({
  conversation_id:conversationId,user_id:userId,
  client_message_id:el.dataset.clientMessageId,
  role:el.classList.contains("user")?"user":"assistant",
  title:el.dataset.messageTitle||el.querySelector("b")?.textContent||"ZENTRIX",
  content:el.querySelector(".message-body")?.textContent||"",
  created_at:el.dataset.createdAt||new Date().toISOString()
 })).filter(row=>row.client_message_id&&row.content);
 if(messages.length){
  const {error}=await supabase.from("chat_messages").upsert(messages,{onConflict:"conversation_id,client_message_id"});
  if(error)throw error;
 }
 const firstUser=messages.find(row=>row.role==="user");
 const state={
  version:1,symbol:selectedSymbol(),active_timeframe:activeTf,
  user_drawings:userDrawings,ai_structure_drawings:aiStructureDrawings,ai_action_drawings:aiActionDrawings,
  ai_overlay_selection:aiOverlaySelection,overlays_enabled:overlaysEnabled,
  latest_analysis:latestAnalysis
 };
 const now=new Date().toISOString();
 const {error}=await supabase.from("chat_conversations").update({
  title:firstUser?.content?.trim().slice(0,80)||"New chat",
  symbol:selectedSymbol(),active_timeframe:activeTf,chart_state:state,
  updated_at:now,last_message_at:messages.at(-1)?.created_at||now
 }).eq("id",conversationId).eq("user_id",userId);
 if(error)throw error;
 const conversation=chatConversations.find(item=>item.id===conversationId);
 if(conversation){conversation.title=firstUser?.content?.trim().slice(0,80)||"New chat";conversation.symbol=selectedSymbol();conversation.active_timeframe=activeTf;conversation.chart_state=state;conversation.last_message_at=messages.at(-1)?.created_at||now;}
 refreshConversationSelect(conversationId);
}
function refreshConversationSelect(selectedId=activeConversationId){
 const select=$("conversation-select");if(!select)return;
 select.innerHTML="";
 for(const item of chatConversations){
  const option=document.createElement("option");option.value=item.id;option.textContent=(item.title||"New chat").slice(0,64);select.appendChild(option);
 }
 if(selectedId&&chatConversations.some(item=>item.id===selectedId))select.value=selectedId;
 select.disabled=chatConversations.length===0;
 const remove=$("delete-chat");if(remove)remove.disabled=!selectedId||!chatConversations.some(item=>item.id===selectedId);
}
async function deleteCurrentConversation(){
 const id=activeConversationId;if(!id||!currentSession?.user?.id)return;
 const conversation=chatConversations.find(item=>item.id===id);if(!conversation)return;
 const title=(conversation.title||"New chat").slice(0,70);
 if(!window.confirm("Permanently delete \""+title+"\" and all its messages and saved chart drawings? This cannot be undone."))return;
 if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat();}
 const {error}=await supabase.from("chat_conversations").delete().eq("id",id).eq("user_id",currentSession.user.id);
 if(error)throw error;
 for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key?.startsWith("zentrix.drawings.v2."+id+"."))localStorage.removeItem(key);}
 chatConversations=chatConversations.filter(item=>item.id!==id);
 activeConversationId=null;userDrawings=[];aiStructureDrawings=[];aiOverlaySelection=[];latestAnalysis=null;selectedUserDrawingId=null;drawingDraft=null;
 refreshConversationSelect();
 if(chatConversations.length)await loadConversation(chatConversations[0].id);
 else await createNewConversation();
}
async function loadConversationList(){
 const {data,error}=await supabase.from("chat_conversations")
  .select("id,title,symbol,active_timeframe,chart_state,created_at,updated_at,last_message_at")
  .order("last_message_at",{ascending:false}).limit(50);
 if(error)throw error;
 chatConversations=data||[];refreshConversationSelect();
}
async function loadConversation(conversationId){
 const conversation=chatConversations.find(item=>item.id===conversationId);if(!conversation)return;
 if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat();}
 chatRestoreInProgress=true;activeConversationId=conversationId;
 if([...$("symbol").options].some(option=>option.value===conversation.symbol))$("symbol").value=conversation.symbol;
 activeTf=["1m","5m","15m","30m","1h","4h","1d"].includes(conversation.active_timeframe)?conversation.active_timeframe:"1m";
 document.querySelectorAll("#timeframes button").forEach(button=>button.classList.toggle("active",button.dataset.tf===activeTf));
 const state=conversation.chart_state||{};
 if(Array.isArray(state.user_drawings))userDrawings=state.user_drawings;
 else{
  try{
   const legacy=JSON.parse(localStorage.getItem("zentrix.drawings.v1."+selectedSymbol()+"."+activeTf)||"[]");
   userDrawings=Array.isArray(legacy)?legacy.filter(d=>d&&d.id&&Array.isArray(d.points)):[];
   localStorage.setItem("zentrix.drawings.v1.migrated","1");
  }catch(_){userDrawings=[];}
 }
 aiStructureDrawings=Array.isArray(state.ai_structure_drawings)?state.ai_structure_drawings:[];
 aiActionDrawings=Array.isArray(state.ai_action_drawings)?state.ai_action_drawings:[];
 aiOverlaySelection=Array.isArray(state.ai_overlay_selection)?state.ai_overlay_selection:[];
 overlaysEnabled=state.overlays_enabled===true;
 latestAnalysis=state.latest_analysis?{...state.latest_analysis,stale:true}:null;
 const {data:messages,error}=await supabase.from("chat_messages")
  .select("client_message_id,role,title,content,created_at")
  .eq("conversation_id",conversationId).order("created_at",{ascending:true}).limit(500);
 $("chat-log").innerHTML="";
 if(error){
  $("chat-log").innerHTML="<div class='welcome-state'><h3>Chat history unavailable</h3><p>"+esc(error.message)+"</p></div>";
 }else if(messages?.length){messages.forEach(renderStoredMessage);}
 else $("chat-log").innerHTML="<div class='welcome-state'><div class='welcome-icon'>✦</div><h3>What should we analyse?</h3><p>Ask about a market, a setup, or the price structure.</p></div>";
 try{localStorage.setItem(drawingStorageKey(),JSON.stringify(userDrawings));}catch(_){}
 chartHasData=false;calculatePosition();drawChartOverlays();
 await loadChart();await loadFeedStatus();subscribeMarketData();
 refreshConversationSelect(conversationId);chatRestoreInProgress=false;
}
async function createNewConversation(){
 if(!currentSession?.user?.id)return;
 const {data,error}=await supabase.from("chat_conversations").insert({
  user_id:currentSession.user.id,title:"New chat",symbol:selectedSymbol(),active_timeframe:activeTf,chart_state:{version:1}
 }).select("id,title,symbol,active_timeframe,chart_state,created_at,updated_at,last_message_at").single();
 if(error)throw error;
 chatConversations.unshift(data);
 await loadConversation(data.id);
}
async function initChatHistory(){
 try{
  await loadConversationList();
  if(chatConversations.length)await loadConversation(chatConversations[0].id);
  else await createNewConversation();
 }catch(error){
  console.error("ZENTRIX chat history initialization failed",error);
  $("analysis-stage").textContent="Chat history could not be loaded. Check your connection and reload.";
 }
}
$("conversation-select")?.addEventListener("change",()=>{const id=$("conversation-select").value;if(id&&id!==activeConversationId)loadConversation(id).catch(error=>console.warn("Could not restore saved chat",error));});
$("new-chat")?.addEventListener("click",()=>createNewConversation().catch(error=>addMessage("assistant","CHAT HISTORY","A new chat could not be created: "+(error?.message||"Unknown error"))));
$("delete-chat")?.addEventListener("click",()=>deleteCurrentConversation().catch(error=>addMessage("assistant","CHAT HISTORY","The conversation could not be deleted: "+(error?.message||"Unknown error"))));
function setChartMessage(html){$("chart-empty").style.display="grid";$("chart-empty").innerHTML=html;}
function showAuth(){$("auth-view").classList.remove("hidden");$("workspace").classList.add("hidden");$("signout").classList.add("hidden");setPill("SIGNED OUT");}
function subscribeMarketData(){
  if(marketDataChannel){supabase.removeChannel(marketDataChannel);marketDataChannel=null;}
  pendingRealtimeRow=null;
  if(!currentSession)return;
  const symbol=selectedSymbol();
  const route=resolveProviderRoute(symbol);
  // Never subscribe a Binance-routed crypto chart to Supabase Twelve Data BTC/USD rows.
  if(route?.browserDirectRest&&route.primaryProvider==="Binance")return;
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
        
      },100);
    }).subscribe(status=>{if(status==="CHANNEL_ERROR"||status==="TIMED_OUT"){$("feed-label").textContent="LIVE UPDATES DISCONNECTED";}});
}
function closeLiveMarketStream(manual=false){
  ++liveStreamGeneration;
  if(liveReconnectTimer){clearTimeout(liveReconnectTimer);liveReconnectTimer=null;}
  const ws=liveMarketSocket;liveMarketSocket=null;
  if(ws){try{ws.onclose=null;ws.close(1000,"workspace stream reset");}catch(_){}}
  liveCandle=null;liveStreamSymbol=null;
  if(manual)liveStreamBlocked=false;
}
function scheduleLiveReconnect(symbol,generation){
  if(!currentSession||liveStreamBlocked||generation!==liveStreamGeneration||symbol!==selectedSymbol())return;
  if(liveReconnectTimer)clearTimeout(liveReconnectTimer);
  const delay=Math.min(15000,1000*Math.pow(2,Math.min(liveReconnectAttempt++,4)));
  liveReconnectTimer=setTimeout(()=>connectLiveMarketStream(),delay);
}
async function connectLiveMarketStream(){
  if(!currentSession||document.visibilityState==="hidden"||liveStreamBlocked)return;
  const symbol=selectedSymbol();
  const route=resolveProviderRoute(symbol);
  if(route?.browserDirectWs&&route.primaryProvider==="Binance"){
    const wsTf=activeTf;
    const wsUrl=buildBinanceKlineStreamUrl(symbol,wsTf);
    const streamKey=symbol+"|"+wsTf;
    if(liveMarketSocket&&liveStreamSymbol===streamKey&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(liveMarketSocket.readyState))return;
    closeLiveMarketStream(false);
    const generation=liveStreamGeneration;
    liveStreamSymbol=streamKey;liveCandle=null;liveStreamConnectedAtMs=0;
    try{
      const ws=new WebSocket(wsUrl);liveMarketSocket=ws;
      $("feed-label").textContent="CONNECTING BINANCE PUBLIC STREAM";
      $("feed-detail").textContent="Connecting directly to public Binance Vision kline stream ("+route.providerSymbols.binance+" "+wsTf+"). Zero API keys required; USDT spot proxy.";
      ws.onopen=()=>{
        if(generation!==liveStreamGeneration)return;
        liveReconnectAttempt=0;liveStreamConnectedAtMs=Date.now();
        $("feed-label").textContent="LIVE · BINANCE PUBLIC SPOT";
        $("feed-pill").textContent="LIVE · BINANCE";$("feed-pill").className="pill good";
      };
      ws.onmessage=event=>{
        if(generation!==liveStreamGeneration||streamKey!==selectedSymbol()+"|"+activeTf)return;
        let msg;try{msg=JSON.parse(event.data);}catch(_){return;}
        const k=msg?.k;if(!k)return;
        const barTime=Math.floor(Number(k.t)/1000);
        const o=Number(k.o),h=Number(k.h),l=Number(k.l),c=Number(k.c);
        if(![barTime,o,h,l,c].every(Number.isFinite)||h<Math.max(o,c,l)||l>Math.min(o,c,h))return;
        liveLastTickAt=Date.now();liveServerOffsetMs=0;
        const isClosed=k.x===true;
        const bar={time:barTime,open:o,high:h,low:l,close:c,closed:isClosed};
        if(isClosed){
          if(!currentBars.length||barTime>currentBars[currentBars.length-1].time)currentBars.push(bar);
          else if(currentBars[currentBars.length-1].time===barTime)currentBars[currentBars.length-1]=bar;
          liveCandle=null;
          mtfBarsCache[symbol+":"+wsTf]=currentBars.slice(-180);
          if(latestAnalysis?.symbol===symbol)latestAnalysis.stale=true;
          runLocalAnalysisForActiveChart(false);
        }else{
          liveCandle={...bar,partial:false};
        }
        try{
          candleSeries?.update({time:bar.time,open:bar.open,high:bar.high,low:bar.low,close:bar.close});
          if(!barTimes.length||barTime>barTimes[barTimes.length-1])barTimes.push(barTime);
        }catch(_){}
        activeSnapshot=buildMarketDataSnapshot({
          symbol,timeframe:wsTf,provider:"Binance",
          providerSymbol:route.providerSymbols.binance,
          quoteBasis:route.quoteBasis,
          closedCandles:currentBars,formingCandle:liveCandle,
          liveTick:{symbol,price:c,receivedAtMs:liveLastTickAt},
        });
        $("chart-empty").style.display="none";chartHasData=true;
        $("chart-price").textContent=c.toLocaleString("en-US",{maximumFractionDigits:6});
        $("chart-time").textContent=(isClosed?"BINANCE CLOSED CANDLE":"BINANCE LIVE KLINE")+" · "+new Date(Number(msg.E||Date.now())).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
        $("feed-detail").textContent="Binance Public Vision · "+route.providerSymbols.binance+" "+wsTf+" · "+(isClosed?"candle closed":"forming candle")+" · USDT spot proxy (no API key required).";
        evaluateTrackedSetups(symbol,bar,true);
        if(multiChart?.isActive())multiChart.applyTick({symbol,provider:"Binance",price:c,timestamp:msg.E||Date.now()});
        updateCandleClockProvider();updateCandleClockAnchor();updateAIContextPill();drawChartOverlays();
      };
      ws.onerror=()=>{if(generation===liveStreamGeneration)$("feed-label").textContent="BINANCE STREAM ERROR";};
      ws.onclose=()=>{if(generation!==liveStreamGeneration)return;liveMarketSocket=null;liveCandle=null;scheduleLiveReconnect(symbol,generation);};
    }catch(error){
      $("feed-label").textContent="BINANCE STREAM UNAVAILABLE";
      $("feed-detail").textContent=String(error?.message||error);
    }
    return;
  }
  if(activeChartProvider==="OANDA"){
    closeLiveMarketStream(false);
    $("feed-label").textContent="OANDA CANDLES · NO MIXED LIVE FEED";
    $("feed-detail").textContent="The selected OANDA candle feed does not use the Twelve Data tick stream. The candle clock follows the selected candle timestamps.";
    return;
  }
  if(liveMarketSocket&&liveStreamSymbol===symbol&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(liveMarketSocket.readyState))return;
  // Refresh JWT before opening/reconnecting WS so expired tokens do not cause 401 loops.
  let accessToken=currentSession.access_token;
  try{
    const {data}=await supabase.auth.getSession();
    if(data?.session?.access_token){currentSession=data.session;accessToken=data.session.access_token;}
  }catch(_){}
  if(!accessToken||symbol!==selectedSymbol()||document.visibilityState==="hidden"||liveStreamBlocked)return;
  closeLiveMarketStream(false);
  const generation=liveStreamGeneration,socketUrl=SUPABASE_URL.replace(/^https:/,"wss:")+"/functions/v1/zentrix-live-stream?symbol="+encodeURIComponent(symbol);
  liveStreamSymbol=symbol;liveCandle=null;liveStreamConnectedAtMs=0;
  try{
    const ws=new WebSocket(socketUrl,["jwt-"+accessToken]);liveMarketSocket=ws;
    $("feed-label").textContent="CONNECTING LIVE PRICE STREAM";
    $("feed-detail").textContent="Authenticating a private Twelve Data stream for "+symbol+". Provider credentials remain server-side.";
    ws.onopen=()=>{if(generation!==liveStreamGeneration)return;liveReconnectAttempt=0;};
    ws.onmessage=event=>{
      if(generation!==liveStreamGeneration)return;
      let message;try{message=JSON.parse(event.data);}catch(_){return;}
      if(message.type==="stream_connected"){
        liveStreamConnectedAtMs=Date.now();
        $("feed-label").textContent="LIVE STREAM CONNECTED";
        $("feed-pill").textContent="LIVE · TWELVE DATA";$("feed-pill").className="pill good";
        $("feed-detail").textContent="Twelve Data live price stream · "+symbol+" · waiting for first tick. Current forming candle is provisional until the next full timeframe boundary.";
        return;
      }
      if(message.type==="tick"){applyLiveTick(message);return;}
      if(message.type==="stream_restarting"||message.type==="stream_disconnected"){
        $("feed-label").textContent="RECONNECTING LIVE STREAM";
        $("feed-detail").textContent="Refreshing the secure market-data connection. Historical candles remain visible.";
        return;
      }
      if(message.type==="stream_error"){
        liveStreamBlocked=message.permanent===true;
        $("feed-label").textContent="LIVE STREAM UNAVAILABLE";
        $("feed-pill").textContent="STREAM UNAVAILABLE";$("feed-pill").className="pill warn";
        $("feed-detail").textContent=String(message.message||"Provider did not permit this live stream.")+" Historical snapshots remain available; verify your Twelve Data WebSocket plan and symbol entitlement.";
        try{ws.close(1011,"provider stream unavailable");}catch(_){}
      }
    };
    ws.onerror=()=>{if(generation===liveStreamGeneration){$("feed-label").textContent="LIVE STREAM CONNECTION ERROR";}};
    ws.onclose=()=>{if(generation!==liveStreamGeneration)return;liveMarketSocket=null;liveCandle=null;scheduleLiveReconnect(symbol,generation);};
  }catch(error){
    $("feed-label").textContent="LIVE STREAM ERROR";
    $("feed-detail").textContent=String(error?.message||error);
    scheduleLiveReconnect(symbol,generation);
  }
}
function applyLiveTick(tick){
  if(multiChart?.isActive())multiChart.applyTick({...tick,provider:tick.provider||"Twelve Data"});
  if(activeChartProvider==="Binance"||activeChartProvider==="OANDA")return;
  if(!candleSeries||liveChartContext!==selectedSymbol()+"|"+activeTf||tick.symbol!==selectedSymbol()||!Number.isFinite(Number(tick.price))||Number(tick.price)<=0)return;
  const stamp=Number(tick.timestamp),timeMs=stamp>1e12?stamp:stamp*1000;
  if(!Number.isFinite(timeMs)||timeMs<=0)return;
  const received=Date.parse(tick.received_at||"");
  liveServerOffsetMs=Number.isFinite(received)?received-Date.now():0;
  liveLastTickAt=Date.now();
  const step=tfSeconds[activeTf]||60,bucket=Math.floor(timeMs/1000/step)*step,price=Number(tick.price);
  const lastLoaded=barTimes.length?barTimes[barTimes.length-1]:0;
  if(bucket<lastLoaded)return;
  if(!liveCandle||bucket>liveCandle.time){
    liveCandle={time:bucket,open:price,high:price,low:price,close:price,closed:false};
    liveCandlePartial=liveStreamConnectedAtMs>bucket*1000;
  }else if(bucket===liveCandle.time){
    liveCandle.high=Math.max(liveCandle.high,price);
    liveCandle.low=Math.min(liveCandle.low,price);
    liveCandle.close=price;
  }else return;
  try{
    candleSeries.update({time:liveCandle.time,open:liveCandle.open,high:liveCandle.high,low:liveCandle.low,close:liveCandle.close});
    if(!barTimes.length||bucket>barTimes[barTimes.length-1])barTimes.push(bucket);
  }catch(_){return;}
  // Keep closed candles strictly separate from the live forming candle in activeSnapshot
  const tickRoute=resolveProviderRoute(selectedSymbol());
  activeSnapshot=buildMarketDataSnapshot({
    symbol:selectedSymbol(),
    timeframe:activeTf,
    provider:activeChartProvider,
    providerSymbol:tickRoute?.providerSymbols?.twelvedata||selectedSymbol(),
    quoteBasis:tickRoute?.quoteBasis||null,
    closedCandles:currentBars,
    formingCandle:{...liveCandle,partial:liveCandlePartial},
    liveTick:{symbol:tick.symbol,price,receivedAtMs:liveLastTickAt},
  });
  $("chart-empty").style.display="none";chartHasData=true;
  $("chart-price").textContent=price.toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent=(liveCandlePartial?"LIVE CANDLE · PARTIAL SINCE CONNECTION":"LIVE CANDLE · STREAM BUILT")+" · "+new Date(timeMs).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  const liveProvLabel=String(tick.provider||activeChartProvider||"DATA").toUpperCase();
  $("feed-label").textContent="LIVE · "+liveProvLabel;
  $("feed-pill").textContent="LIVE · "+liveProvLabel;$("feed-pill").className="pill good";
  $("feed-detail").textContent=tick.provider+" · "+tick.symbol+" · last tick "+Math.max(0,Math.round((Date.now()-liveLastTickAt)/1000))+"s ago. Bid "+(tick.bid??"—")+" / Ask "+(tick.ask??"—")+". First candle after connecting is marked partial; live ticks are reference data, not execution prices.";
  if(latestAnalysis)latestAnalysis.stale=true;
  evaluateTrackedSetups(tick.symbol,liveCandle,true);
  updateAIContextPill();
  chart?.timeScale().scrollToRealTime();updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
}
function updateCandleClockProvider(){
 const el=$("candle-clock-price");if(!el)return;
 const price=Number(candleSeries?.data?.().at(-1)?.close);
 el.textContent=Number.isFinite(price)?price.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:6}):"—";
}
function updateCandleClockAnchor(){
 const line=$("candle-clock-line");if(!line||!chart||!candleSeries||!barTimes.length){if(line)line.style.display="none";return;}
 const last=candleSeries.data().at(-1),price=Number(last?.close);
 const y=Number.isFinite(price)?candleSeries.priceToCoordinate(price):null;
 const plotWidth=chart.timeScale().width();
 if(y===null||!Number.isFinite(y)||!Number.isFinite(plotWidth)||plotWidth<=0){line.style.display="none";return;}
 line.style.display="block";line.style.left="0px";line.style.width=plotWidth+"px";line.style.top=Math.max(0,Math.min($("chart").clientHeight-1,y))+"px";
 const label=$("candle-clock");if(label){const labelHeight=label.offsetHeight||30;label.style.top=Math.max(0,Math.min($("chart").clientHeight-labelHeight,y-labelHeight/2))+"px";label.style.right="0px";label.style.left="auto";}
}
function updateCandleCountdown(){
 const el=$("candle-countdown");if(!el)return;
 const step=tfSeconds[activeTf]||60,now=(Date.now()+liveServerOffsetMs)/1000;
 const last=Number(barTimes.at(-1));
 if(!Number.isFinite(last)){el.textContent="--:--";return;}
 // Stored history contains closed candles; a live stream may append the forming candle.
 // Infer the candle state from its feed timestamp so reconnects do not reset the clock.
 const candleIsForming=last+step>now;
 const nextClose=last+(candleIsForming?step:step*2);
 // Never roll a stale or closed-market timestamp forward to an invented future candle.
 if(nextClose<=now){el.textContent="--:--";updateCandleClockProvider();updateCandleClockAnchor();return;}
 const remaining=Math.max(0,Math.ceil(nextClose-now));
 const hh=Math.floor(remaining/3600),mm=Math.floor((remaining%3600)/60),ss=remaining%60;
 el.textContent=step>=3600?String(hh).padStart(2,"0")+":"+String(mm).padStart(2,"0")+":"+String(ss).padStart(2,"0"):String(mm).padStart(2,"0")+":"+String(ss).padStart(2,"0");
 updateCandleClockProvider();updateCandleClockAnchor();
}
setInterval(updateCandleCountdown,1000);

function showWorkspace(session){currentSession=session;$("auth-view").classList.add("hidden");$("workspace").classList.remove("hidden");$("signout").classList.remove("hidden");setPill("AUTHENTICATED","good");initChart();initChatHistory().then(()=>{connectLiveMarketStream();return syncMarket(selectedSymbol(),"initial",activeTf);}).catch(error=>console.warn("Workspace initialization failed",error));}


$("auth-form").addEventListener("submit",async e=>{e.preventDefault();if(busy)return;busy=true;$("auth-submit").disabled=true;try{const email=$("email").value.trim(),password=$("password").value;const r=await supabase.auth.signInWithPassword({email,password});if(r.error)throw r.error;showWorkspace(r.data.session);}catch(err){authMessage(err.message||"Authentication failed.",true);}finally{busy=false;$("auth-submit").disabled=false;$("auth-submit").textContent="Sign in";}});
$("signout").addEventListener("click",async()=>{closeLiveMarketStream(true);if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat().catch(()=>{});}if(marketDataChannel){await supabase.removeChannel(marketDataChannel);marketDataChannel=null;}await supabase.auth.signOut();currentSession=null;activeConversationId=null;chatConversations=[];showAuth();});
function selectedSymbol(){return $("symbol").value;}
function drawingStorageKey(){return "zentrix.drawings.v2."+(activeConversationId||"default")+"."+selectedSymbol()+"."+activeTf;}
function loadUserDrawings(){
 try{
  let raw=localStorage.getItem(drawingStorageKey());
  if(raw===null&&activeConversationId&&localStorage.getItem("zentrix.drawings.v1.migrated")!=="1"){
   raw=localStorage.getItem("zentrix.drawings.v1."+selectedSymbol()+"."+activeTf);
   if(raw!==null)localStorage.setItem(drawingStorageKey(),raw);
   localStorage.setItem("zentrix.drawings.v1.migrated","1");
  }
  const v=JSON.parse(raw||"[]");userDrawings=Array.isArray(v)?v.filter(d=>d&&d.id&&Array.isArray(d.points)):[];
 }catch(_){userDrawings=[];}
 selectedUserDrawingId=null;drawingDraft=null;drawChartOverlays();
}
function saveUserDrawings(){
 try{localStorage.setItem(drawingStorageKey(),JSON.stringify(userDrawings));}
 catch(_){addMessage("assistant","DRAWINGS","Local drawing storage is unavailable in this browser.");}
 scheduleChatSave();
}
function setDrawingTool(tool){
 activeDrawTool=tool;drawingDraft=null;dragState=null;
 document.querySelectorAll("[data-draw-tool]").forEach(b=>b.classList.toggle("active",b.dataset.drawTool===tool));
 const drawing=Boolean(tool&&!["pan","crosshair"].includes(tool));
 if(overlayCanvas)overlayCanvas.style.pointerEvents=drawing?"auto":"none";
 const host=$("chart");if(host)host.dataset.activeTool=tool||"pan";
 if(chart)chart.applyOptions({crosshair:{mode:LightweightCharts.CrosshairMode?.Normal??0}});
 drawChartOverlays();
}
function chartPointFromEvent(e){const r=overlayCanvas.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top,t=chart.timeScale().coordinateToTime(x),price=candleSeries.coordinateToPrice(y);if(t==null||!Number.isFinite(Number(price)))return null;return {time:typeof t==="number"?t:Math.floor(Date.UTC(t.year,t.month-1,t.day)/1000),price:Number(price),x,y};}
function nearestDrawingAnchor(p){
 let best=null;
 const consider=(d,index,dist)=>{if(dist<18&&(!best||dist<best.dist))best={id:d.id,index,dist};};
 const ts=chart.timeScale();
 for(const d of userDrawings){
  const pts=d.points||[];
  const coords=pts.map(a=>({x:ts.timeToCoordinate(snapTimestampToBar(a.time,barTimes)),y:candleSeries.priceToCoordinate(a.price)}));
  for(let i=0;i<coords.length;i++){const q=coords[i];if(q.x!=null&&q.y!=null)consider(d,i,Math.hypot(q.x-p.x,q.y-p.y));}
  if(d.type==="horizontal"&&coords[0]?.y!=null)consider(d,0,Math.abs(coords[0].y-p.y));
  if(d.type==="vertical"&&coords[0]?.x!=null)consider(d,0,Math.abs(coords[0].x-p.x));
  if((d.type==="zone"||d.type==="rr_long"||d.type==="rr_short")&&coords.length>1&&coords.every(q=>q.x!=null&&q.y!=null)){
   const x1=Math.min(coords[0].x,coords[1].x),x2=Math.max(coords[0].x,coords[1].x),y1=Math.min(coords[0].y,coords[1].y),y2=Math.max(coords[0].y,coords[1].y);
   if(p.x>=x1-4&&p.x<=x2+4&&p.y>=y1-4&&p.y<=y2+4)consider(d,0,Math.hypot(p.x-coords[0].x,p.y-coords[0].y)<Math.hypot(p.x-coords[1].x,p.y-coords[1].y)?0:1);
  }
  if((d.type==="trendline"||d.type==="arrow"||d.type==="measure"||d.type==="fib")&&coords.length>1&&coords.every(q=>q.x!=null&&q.y!=null)){
   const a=coords[0],b=coords[1],dx=b.x-a.x,dy=b.y-a.y,len2=dx*dx+dy*dy,u=len2?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/len2)):0;
   consider(d,u<.5?0:1,Math.hypot(p.x-(a.x+u*dx),p.y-(a.y+u*dy)));
  }
 }
 return best;
}
function finishUserDrawing(){if(!drawingDraft)return;userDrawings.push({id:"ud-"+Date.now()+"-"+(++drawIdCounter),type:drawingDraft.type,points:drawingDraft.points.slice(0,2),text:drawingDraft.text,color:"#b8f58a"});selectedUserDrawingId=userDrawings[userDrawings.length-1].id;drawingDraft=null;saveUserDrawings();drawChartOverlays();}
function onDrawingPointerDown(e){if(!activeDrawTool||["pan","crosshair"].includes(activeDrawTool)||!chartHasData)return;const p=chartPointFromEvent(e);if(!p)return;e.preventDefault();overlayCanvas.setPointerCapture?.(e.pointerId);
 if(activeDrawTool==="cursor"){const hit=nearestDrawingAnchor(p);selectedUserDrawingId=hit?.id||null;dragState=hit?{id:hit.id,index:hit.index}:null;drawChartOverlays();return;}
 if(activeDrawTool==="eraser"){const hit=nearestDrawingAnchor(p);if(hit){userDrawings=userDrawings.filter(d=>d.id!==hit.id);saveUserDrawings();}drawChartOverlays();return;}
 if(activeDrawTool==="text"){const text=window.prompt("Chart note:","Note");if(text?.trim()){drawingDraft={type:"text",points:[p],text:text.trim().slice(0,80)};finishUserDrawing();}return;}
 if(activeDrawTool==="horizontal"||activeDrawTool==="vertical"){drawingDraft={type:activeDrawTool,points:[p]};finishUserDrawing();return;}
 if(!drawingDraft){drawingDraft={type:activeDrawTool,points:[p]};drawChartOverlays();}else{drawingDraft.points.push(p);finishUserDrawing();}
}
function onDrawingPointerMove(e){if(!activeDrawTool||["pan","crosshair"].includes(activeDrawTool)||!chartHasData)return;const p=chartPointFromEvent(e);if(!p)return;if(dragState){const d=userDrawings.find(x=>x.id===dragState.id);if(d?.points[dragState.index]){d.points[dragState.index]={time:p.time,price:p.price};drawChartOverlays();}}else if(drawingDraft){drawingDraft.preview=p;drawChartOverlays();}}
function onDrawingPointerUp(){if(dragState){dragState=null;saveUserDrawings();}}
function undoUserDrawing(){userDrawings.pop();saveUserDrawings();drawChartOverlays();}
function clearUserDrawings(){if(!userDrawings.length||!window.confirm("Delete all manual drawings for "+selectedSymbol()+" "+activeTf+"?"))return;userDrawings=[];selectedUserDrawingId=null;saveUserDrawings();drawChartOverlays();}


let aiCursorNode=null,aiCursorRun=0,aiCursorStartedAt=0,aiCursorTicker=null,aiCursorStatusLabel='AI is working',aiCursorAnchor=null,aiCursorMoving=false,aiDemoDrawings=[];
let aiRevealProgress=null,lastOverlayStats={drawn:0,skipped:0,total:0},barTimes=[],canvasBackingKey="";
function ensureAICursor(){
 const host=$("chart");if(!host)return null;
 if(!aiCursorNode){aiCursorNode=document.createElement("div");aiCursorNode.className="zentrix-ai-cursor";aiCursorNode.innerHTML='<span class="ai-cursor-arrow">➤</span><span class="ai-cursor-label">AI</span><span class="ai-cursor-handle"></span>';aiCursorNode.setAttribute("aria-hidden","true");host.appendChild(aiCursorNode);}
 return aiCursorNode;
}
// Lightweight Charts 4.2.2 timeToCoordinate() only matches a time that is exactly a bar's
// open time (otherwise null). Snap any stored timestamp to the bar that contains it.
function snapToBarTime(t){
 t=Number(t);if(!Number.isFinite(t)||!barTimes.length)return t;
 if(t<barTimes[0]||t>barTimes[barTimes.length-1])return t;
 let lo=0,hi=barTimes.length-1;
 while(lo<hi){const mid=(lo+hi+1)>>1;if(barTimes[mid]<=t)lo=mid;else hi=mid-1;}
 return barTimes[lo];
}
function cursorPoint(time,price){
 if(!chart||!candleSeries)return null;
 const ts=chart.timeScale(),w=ts.width(),h=$("chart").clientHeight,visible=ts.getVisibleRange();
 let x=ts.timeToCoordinate(snapToBarTime(time)),y=candleSeries.priceToCoordinate(Number(price));
 // Keep the operator cursor visible when a structure anchor sits just outside
 // the current viewport; clamp to the nearest chart edge instead of aborting.
 if(x==null||!Number.isFinite(x)){
  if(visible&&Number(time)<Number(visible.from))x=8;
  else if(visible&&Number(time)>Number(visible.to))x=Math.max(8,w-8);
  else x=Math.max(8,Math.min(w-8,w*.5));
 }
 if(y==null||!Number.isFinite(y))y=Math.max(18,Math.min(h-18,h*.5));
 return {x,y};
}
function pointAtScreen(x,y){
 const time=chart?.timeScale().coordinateToTime(x),price=candleSeries?.coordinateToPrice(y);
 if(time==null||!Number.isFinite(Number(price)))return null;
 return {time:typeof time==="number"?time:Math.floor(Date.UTC(time.year,time.month-1,time.day)/1000),price:Number(price)};
}
function setAICursorStatus(label,started=aiCursorStartedAt){
 aiCursorStatusLabel=label;const el=$("ai-cursor-status");if(!el)return;
 const elapsed=Math.max(0,(performance.now()-started)/1000);
 el.textContent=label+" · "+elapsed.toFixed(1)+"s";
 if(!aiCursorMoving&&aiCursorAnchor&&aiCursorNode){const p=cursorPoint(aiCursorAnchor.time,aiCursorAnchor.price);if(p){aiCursorNode.style.transform="translate("+p.x+"px,"+p.y+"px)";aiCursorNode._zentrixPoint=p;}}
}
function showAICursor(label="AI is working"){
 const node=ensureAICursor();if(!node)return;
 aiCursorStartedAt=performance.now();node.classList.add("is-active");node.style.opacity="1";setAICursorStatus(label);
 if(aiCursorTicker)clearInterval(aiCursorTicker);aiCursorTicker=setInterval(()=>setAICursorStatus(aiCursorStatusLabel),100);
}
function hideAICursor(){
 ++aiCursorRun;aiCursorAnchor=null;aiCursorMoving=false;if(aiCursorTicker){clearInterval(aiCursorTicker);aiCursorTicker=null;}
 if(aiCursorNode){aiCursorNode.classList.remove("is-active","is-drawing");aiCursorNode.style.opacity="0";}
 const status=$("ai-cursor-status");if(status)status.textContent="";
 if(aiRevealProgress){aiRevealProgress=null;drawChartOverlays();}
}
function animateCursorTo(anchor,label="Marking chart",duration=500,onFrame=null){
 return new Promise(resolve=>{
  const node=ensureAICursor(),run=aiCursorRun;if(!node||!chart||!candleSeries){resolve(false);return;}
  aiCursorAnchor={time:Number(anchor.time),price:Number(anchor.price)};aiCursorMoving=true;
  const start=performance.now(),from=node._zentrixPoint||{x:Math.max(20,chart.timeScale().width()*.5),y:$("chart").clientHeight*.5};
  node.querySelector(".ai-cursor-label").textContent="AI";
  node.classList.add("is-active");node.style.opacity="1";setAICursorStatus(label);
  const frame=now=>{
   if(run!==aiCursorRun){resolve(false);return;}
   const raw=Math.min(1,(now-start)/duration),ease=raw<.5?4*raw*raw*raw:1-Math.pow(-2*raw+2,3)/2;
   const target=cursorPoint(anchor.time,anchor.price);
   if(!target){resolve(false);return;}
   const x=from.x+(target.x-from.x)*ease,y=from.y+(target.y-from.y)*ease;
   node.style.transform="translate("+x+"px,"+y+"px)";
   node._zentrixPoint={x,y};
   if(onFrame)onFrame(x,y,ease);
   setAICursorStatus(label);
   if(raw<1)requestAnimationFrame(frame);else{aiCursorMoving=false;resolve(true);}
  };
  requestAnimationFrame(frame);
 });
}
async function animateAIDrawings(prompt=""){
 const p=String(prompt||"").toLowerCase();
 const allStructures=/\b(structure|structures|important levels|chart levels|all)\b/.test(p);
 const wantsLiquidity=allStructures||/\b(bsl|ssl|liquidity|buy[- ]side|sell[- ]side|swing high|swing low)\b/.test(p);
 const wantsRange=allStructures||/\b(equilibrium|\beq\b|premium|discount|dealing range)\b/.test(p);
 const wantsFvg=allStructures||/\b(fvg|fair value gap|imbalance)\b/.test(p);
 const wantsOB=allStructures||/\b(order block|\bob\b)\b/.test(p);
 const wantsStructure=allStructures||/\b(bos|choch|ch\s*o\s*ch|mss|market structure shift|break of structure)\b/.test(p);
 const explicitDraw=/\b(show|draw|mark|plot|annotate|display)\b/.test(p);
 if(!chart||!candleSeries||!chartHasData)return;
 const run=++aiCursorRun;
 if(!explicitDraw){
  const lastTime=barTimes.at(-1),row=latestAnalysis?.analysis?.ohlc_candles?.[activeTf]?.at(-1);
  const lastPrice=Number(row?.[4]??String($("chart-price")?.textContent||"").replace(/,/g,""));
  if(Number.isFinite(Number(lastTime))&&Number.isFinite(lastPrice)){
   showAICursor("Reviewing "+selectedSymbol()+" chart");
   await animateCursorTo({time:Number(lastTime),price:lastPrice},"Inspecting latest candle",520);
   await new Promise(resolve=>setTimeout(resolve,420));if(run===aiCursorRun)hideAICursor();
  }
  return;
 }
 // "Analyse ... and draw the important structure" uses the locally built swing drawings,
 // not the stored engine drawings, so animate exactly what is on screen.
 const aiOnly=aiOverlaySelection.includes("__ai_structure_only__");
 const stored=aiOnly?[]:currentTimeframeDrawings().filter(d=>
  (wantsLiquidity&&d.type==="liquidity")||
  (wantsRange&&(["range","premium_zone","discount_zone"].includes(d.type)))||
  (wantsFvg&&d.type==="fvg")||(wantsOB&&d.type==="order_block")||
  (wantsStructure&&d.type==="event")
 ).slice(0,18);
 const ok=(t,pr)=>Number.isFinite(Number(t))&&Number.isFinite(Number(pr));
 const lastBar=barTimes.length?barTimes[barTimes.length-1]:NaN;
 const endOf=d=>Number.isFinite(Number(d.endTime))?Number(d.endTime):lastBar;
 const plan=[];
 for(const d of stored){
  const label=d.label||d.event||d.type;
  if(d.type==="liquidity"||d.type==="range"){
   if(ok(d.startTime,d.price)&&ok(endOf(d),d.price))plan.push({d,label,points:[{time:Number(d.startTime),price:Number(d.price)},{time:endOf(d),price:Number(d.price)}]});
  }else if(["fvg","order_block","premium_zone","discount_zone"].includes(d.type)){
   if(ok(d.startTime,d.priceHigh)&&ok(endOf(d),d.priceLow))plan.push({d,label,points:[{time:Number(d.startTime),price:Number(d.priceHigh)},{time:endOf(d),price:Number(d.priceLow)}]});
  }else if(d.type==="event"){
   // Only trace events that drawChartOverlays() can actually place on the loaded candles.
   if(ok(d.time,d.price)&&chart.timeScale().timeToCoordinate(snapToBarTime(d.time))!=null)plan.push({d,label,points:[{time:Number(d.time),price:Number(d.price)}]});
  }
 }
 if(aiOnly)for(const d of aiStructureDrawings){
  if((d.type==="trendline"||d.type==="horizontal")&&Array.isArray(d.points)&&d.points.length&&d.points.every(pt=>ok(pt.time,pt.price)))
   plan.push({d,label:d.label||(d.type==="trendline"?"Swing sequence":"Swing level"),points:d.points.map(pt=>({time:Number(pt.time),price:Number(pt.price)}))});
 }
 if(!plan.length){hideAICursor();return;}
 const node=ensureAICursor();if(!node)return;
 // Progressive reveal: a drawing only appears when the cursor reaches it, and
 // lines/zones grow while the cursor traces them (see drawChartOverlays).
 const reveal=new Map();aiRevealProgress=reveal;
 showAICursor("Zentrix is drawing "+plan.length+" chart structures");
 drawChartOverlays();
 const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 try{
  for(let i=0;i<plan.length;i++){
   if(run!==aiCursorRun)return;
   const s=plan[i],first=s.points[0],last=s.points[s.points.length-1];
   node.classList.add("is-drawing");
   const moved=await animateCursorTo(first,"Marking "+s.label,380);
   if(run!==aiCursorRun)return;
   if(!moved)continue;
   reveal.set(s.d,.0001);drawChartOverlays();
   if(s.points.length>1){
    const traced=await animateCursorTo(last,"Tracing "+s.label,560,(x,y,e)=>{reveal.set(s.d,Math.max(.0001,e));drawChartOverlays();});
    if(run!==aiCursorRun)return;
    if(!traced)continue;
   }
   reveal.set(s.d,1);drawChartOverlays();
   setAICursorStatus("Marked "+s.label);
   await pause(i<plan.length-1?110:180);
  }
  if(run===aiCursorRun){
   aiRevealProgress=null;drawChartOverlays();
   node.classList.remove("is-drawing");
   setAICursorStatus("Chart structures marked · "+plan.length+" structures");
   await pause(1100);
   if(run===aiCursorRun)hideAICursor();
  }
 }finally{
  // Never leave drawings hidden if the run was cancelled or failed.
  if(aiRevealProgress===reveal){aiRevealProgress=null;drawChartOverlays();}
 }
}
async function runAICursorTest(){
 if(!chart||!candleSeries||!chartHasData){setAnalysisStage("Load chart candles before testing the cursor",false);return;}
 const run=++aiCursorRun;aiDemoDrawings=[];const w=chart.timeScale().width(),h=$("chart").clientHeight;
 const anchor=(x,y)=>pointAtScreen(x,y);
 const p1=anchor(Math.max(20,w*.36),h*.38),p2=anchor(Math.max(40,w*.57),h*.55),p3=anchor(Math.max(60,w*.62),h*.32),p4=anchor(Math.max(80,w*.78),h*.62),p5=anchor(Math.max(30,w*.48),h*.25);
 if(!p1||!p2||!p3||!p4||!p5){setAnalysisStage("Cursor test needs visible candles and price scale",false);return;}
 overlaysEnabled=true;
 aiDemoDrawings=[{id:"ai-test-line",type:"trendline",points:[p1,p1],color:"#c8ff9b"}];drawChartOverlays();
 showAICursor("Drawing sample line");
 await animateCursorTo(p1,"Moving to line start",500);
 await animateCursorTo(p2,"Drawing sample line",520,(x,y)=>{const q=pointAtScreen(x,y);if(q){aiDemoDrawings[0].points[1]=q;drawChartOverlays();}});
 if(run!==aiCursorRun)return;
 aiDemoDrawings.push({id:"ai-test-zone",type:"zone",points:[p3,p3],color:"#80d7ff"});drawChartOverlays();
 await animateCursorTo(p3,"Moving to zone corner",500);
 await animateCursorTo(p4,"Drawing sample zone",520,(x,y)=>{const q=pointAtScreen(x,y);if(q){aiDemoDrawings[1].points[1]=q;drawChartOverlays();}});
 if(run!==aiCursorRun)return;
 aiDemoDrawings.push({id:"ai-test-label",type:"text",points:[p5],text:"BOS",color:"#ffd58a"});drawChartOverlays();
 await animateCursorTo(p5,"Marking BOS",500);await new Promise(resolve=>setTimeout(resolve,200));
 aiDemoDrawings=[];drawChartOverlays();hideAICursor();setAnalysisStage("Cursor test complete",false);
}
function initChart(){
  if(chart)return;
  if(!window.LightweightCharts){setChartMessage("Chart engine did not load.<br><small>Check your connection and reload Zentrix.</small>");return;}
  const host=$("chart");if(!host||host.clientWidth<10)return;
  chart=LightweightCharts.createChart(host,{width:host.clientWidth,height:host.clientHeight,layout:{background:{type:"solid",color:"#080d12"},textColor:"#8794a6",fontFamily:"DM Mono, monospace",fontSize:10},grid:{vertLines:{color:"#111b26",style:1},horzLines:{color:"#111b26",style:1}},rightPriceScale:{borderColor:"#263342",autoScale:true,scaleMargins:{top:.08,bottom:.12}},timeScale:{borderColor:"#263342",timeVisible:true,secondsVisible:false,rightOffset:8,barSpacing:8,minBarSpacing:3,tickMarkFormatter:(time)=>kolkataDate(time,activeTf==="4h"||activeTf==="1d")},localization:{timeFormatter:(time)=>kolkataDate(time,true)},crosshair:{mode:0,vertLine:{color:"#6fc285aa",width:1,style:2,labelBackgroundColor:"#162b1c"},horzLine:{color:"#6fc285aa",width:1,style:2,labelBackgroundColor:"#162b1c"}},handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:true},handleScale:{axisPressedMouseMove:true,mouseWheel:true,pinch:true}});
  candleSeries=chart.addCandlestickSeries({upColor:"#a7d7b2",downColor:"#df8f91",borderUpColor:"#a7d7b2",borderDownColor:"#df8f91",wickUpColor:"#a7d7b2",wickDownColor:"#df8f91",lastValueVisible:false,priceLineVisible:false});
  overlayCanvas=document.createElement("canvas");overlayCanvas.style.cssText="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:20";host.appendChild(overlayCanvas);overlayCtx=overlayCanvas.getContext("2d");overlayCanvas.style.pointerEvents="none";overlayCanvas.style.touchAction="none";
  ["pointerdown","pointermove","pointerup","pointercancel"].forEach(type=>overlayCanvas.addEventListener(type,({pointerdown:onDrawingPointerDown,pointermove:onDrawingPointerMove,pointerup:onDrawingPointerUp,pointercancel:onDrawingPointerUp})[type]));
  chart.timeScale().subscribeVisibleLogicalRangeChange(()=>drawChartOverlays());
  chart.subscribeCrosshairMove(param=>{
    const hud=$("cursor-readout"),tip=$("drawing-tooltip");
    if(!param||!param.point||param.point.x<0||param.point.y<0){
      cursorState=null;
      if(hoveredDrawingId){hoveredDrawingId=null;drawChartOverlays();}
      if(tip)tip.classList.add("hidden");
      if(hud&&!pinnedCursor)hud.textContent="Move cursor over chart for exact price, candle OHLC & time.";
      updateAIContextPill();
      return;
    }
    const px=candleSeries.coordinateToPrice(param.point.y);
    const t=typeof param.time==="number"?param.time:null;
    const bar=param.seriesData?.get(candleSeries)||null;
    if(Number.isFinite(px)){
      const lastClose=currentBars.at(-1)?.close;
      const distPct=Number.isFinite(lastClose)&&lastClose>0?((px-lastClose)/lastClose)*100:null;
      cursorState={symbol:selectedSymbol(),timeframe:activeTf,price:Number(px),time:t,candle:bar?{open:bar.open,high:bar.high,low:bar.low,close:bar.close}:null};
      if(hud&&!pinnedCursor){
        const pieces=[];
        if(bar)pieces.push(`O ${formatPrice(bar.open)}`,`H ${formatPrice(bar.high)}`,`L ${formatPrice(bar.low)}`,`C ${formatPrice(bar.close)}`);
        pieces.push(`Cursor ${formatPrice(px)}${distPct!==null?` (${distPct>=0?"+":""}${distPct.toFixed(2)}%)`:""}`);
        if(t)pieces.push(kolkataDate(t,true)+" IST");
        hud.textContent=pieces.join(" · ");
      }
      updateAIContextPill();
    }
    // Interactive hover tooltip explaining why an AI drawing was placed
    const hit=lastHitBoxes.find(b=>param.point.x>=b.x&&param.point.x<=b.x+b.w&&param.point.y>=b.y&&param.point.y<=b.y+b.h);
    if(hit&&tip){
      if(hoveredDrawingId!==hit.id){hoveredDrawingId=hit.id;drawChartOverlays();}
      const d=hit.drawing||{};
      tip.innerHTML=`<b>${esc(d.label||d.type||"AI MARK")}</b>${esc(d.evidence||"Derived from validated OHLC structure.")}${d.status?`<br><small style="color:#8fd4a0">Status: ${esc(d.status)}</small>`:""}`;
      tip.style.left=Math.min(host.clientWidth-270,Math.max(8,param.point.x+14))+"px";
      tip.style.top=Math.min(host.clientHeight-90,Math.max(8,param.point.y+12))+"px";
      tip.classList.remove("hidden");
    }else if(tip){
      if(hoveredDrawingId){hoveredDrawingId=null;drawChartOverlays();}
      tip.classList.add("hidden");
    }
  });
  if("ResizeObserver" in window){chartResizeObserver=new ResizeObserver(()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});chartResizeObserver.observe(host);}
  window.addEventListener("resize",()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});
}
function applyRealtimeCandle(row){
  if(!row||!candleSeries||row.instrument_symbol!==selectedSymbol()||row.timeframe!==activeTf)return;
  const time=candleOpenTime(row,row.timeframe);
  const values=[row.open_price,row.high_price,row.low_price,row.close_price].map(Number);
  if(!Number.isFinite(time)||values.some(v=>!Number.isFinite(v))||row.quality_status!=="valid"||row.is_delayed||row.raw_metadata?.closed_candle!==true)return;
  if(values[1]<Math.max(values[0],values[3],values[2])||values[2]>Math.min(values[0],values[3],values[1]))return;
  const bar={time,open:values[0],high:values[1],low:values[2],close:values[3]};
  candleSeries.update(bar);
  if(!barTimes.length||time>barTimes[barTimes.length-1])barTimes.push(time);
  if(!currentBars.length||time>currentBars[currentBars.length-1].time)currentBars.push(bar);
  else if(currentBars[currentBars.length-1].time===time)currentBars[currentBars.length-1]=bar;
  $("chart-price").textContent=values[3].toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date(row.observed_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  updateCandleClockProvider();updateCandleClockAnchor();if(latestAnalysis)latestAnalysis.stale=true;
  const overlayStatus=$("chart-overlay-status");
  if(overlayStatus)overlayStatus.textContent="New candle received · overlays refreshed";
  if(currentBars.length>=15){
    mtfBarsCache[selectedSymbol()+":"+activeTf]=currentBars.slice(-180);
    runLocalAnalysisForActiveChart(false);
  }
  evaluateTrackedSetups(row.instrument_symbol,bar,true);
  updateAIContextPill();
  drawChartOverlays();
}
function runLocalAnalysisForActiveChart(announce=false){
  const sym=selectedSymbol();
  if(currentBars.length<15)return null;
  const framesInput={};
  for(const tf of TIMEFRAME_ORDER){
    const cached=mtfBarsCache[sym+":"+tf];
    if(Array.isArray(cached)&&cached.length)framesInput[tf]=cached;
  }
  framesInput[activeTf]=currentBars;
  localMtfAnalysis=analyzeMultiTimeframe(sym,framesInput,{activeTimeframe:activeTf,skipFreshness:false});
  updateMtfMatrixUI(localMtfAnalysis);
  const saveBtn=$("journal-save");if(saveBtn)saveBtn.disabled=false;
  if(announce){
    addMessage("assistant","ZENTRIX · ENGINE",localMtfAnalysis.narrative);
    overlaysEnabled=true;
    drawChartOverlays();
    setAnalysisStage("Instant chart scan complete · "+localMtfAnalysis.timeframes[activeTf]?.drawings?.length+" markers",false);
  }
  return localMtfAnalysis;
}
async function loadChart(){
  if(!currentSession)return;
  const reqGen=++chartLoadGeneration;
  const symbol=selectedSymbol(),tf=activeTf;
  const route=resolveProviderRoute(symbol);
  liveChartContext=null;
  if(!chart)initChart();
  if(!candleSeries){setChartMessage("Chart engine unavailable.<br><small>Reload the page after checking your internet connection.</small>");return;}
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"){
    activeChartProvider="Binance";
    $("chart-symbol").textContent=symbol+" · "+route.providerSymbols.binance;
    $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot (loading…)";
    if(!chartHasData)setChartMessage("Loading "+esc(route.providerSymbols.binance)+" "+esc(tf)+" from Binance Public Vision…");
    let binRes=null,binErr=null;
    try{
      binRes=await fetchBinanceCandles(symbol,tf,350);
    }catch(err){
      binErr=err?.message||"network error";
    }
    if(reqGen!==chartLoadGeneration||symbol!==selectedSymbol()||tf!==activeTf)return;
    if(!binRes?.ok){
      const reason=binErr||binRes?.error||"no valid candles returned";
      candleSeries.setData([]);barTimes=[];currentBars=[];liveCandle=null;activeSnapshot=null;localMtfAnalysis=null;updateMtfMatrixUI(null);
      const line=$("candle-clock-line");if(line)line.style.display="none";if($("candle-clock-price"))$("candle-clock-price").textContent="—";
      chartHasData=false;liveChartContext=symbol+"|"+tf;$("chart-price").textContent="—";$("chart-time").textContent="BINANCE UNAVAILABLE";
      $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot · Unavailable";
      $("feed-pill").textContent="BINANCE · ERROR";$("feed-pill").className="pill bad";
      $("feed-label").textContent="BINANCE PUBLIC VISION UNAVAILABLE";
      $("feed-detail").textContent="Failed to load "+route.providerSymbols.binance+" "+tf+" from Binance Public Vision ("+reason+"). ZENTRIX will NOT silently substitute Twelve Data BTC/USD because quote basis and candle history differ.";
      setChartMessage("Binance "+esc(route.providerSymbols.binance)+" "+esc(tf)+" could not be loaded ("+esc(reason)+").<br><small>Refusing to silently substitute Twelve Data BTC/USD. Click Refresh to retry.</small>");
      drawChartOverlays();updateAIContextPill();
      return;
    }
    activeSnapshot=buildMarketDataSnapshot({
      symbol,timeframe:tf,provider:"Binance",
      providerSymbol:binRes.providerSymbol,
      quoteBasis:binRes.quoteBasis,
      closedCandles:binRes.closedCandles,
      formingCandle:binRes.formingCandle,
      liveTick:null,
      rejectedCount:binRes.rejected,
    });
    const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
    candleSeries.setData(series);
    barTimes=series.map(b=>b.time);
    currentBars=activeSnapshot.closedCandles;
    liveCandle=activeSnapshot.formingCandle;
    mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);
    runLocalAnalysisForActiveChart(false);
    if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==tf)chart.timeScale().fitContent();
    chartHasData=true;liveChartContext=symbol+"|"+tf;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=tf;
    $("chart-symbol").textContent=symbol+" · "+binRes.providerSymbol;
    $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
    $("chart-time").textContent="BINANCE "+(activeSnapshot.formingCandle?"FORMING CANDLE (REST)":"CLOSED CANDLE")+" · "+new Date((activeSnapshot.latestCandleTime+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
    $("chart-empty").style.display="none";
    $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot · "+activeSnapshot.barCount+" closed candles · USDT proxy";
    $("feed-pill").textContent="BINANCE · PUBLIC SPOT";$("feed-pill").className="pill good";
    $("feed-label").textContent="BINANCE PUBLIC VISION · NO KEY";
    $("feed-detail").textContent=route.note+" Historical candles, AI analysis, drawings, and live kline WebSocket all use Binance Public Vision (zero Twelve Data credits used).";
    updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
    evaluateTrackedSetups(symbol,activeSnapshot.lastClosedCandle,activeSnapshot.isFresh);
    updateAIContextPill();
    connectLiveMarketStream();
    return;
  }
  $("chart-symbol").textContent=symbol;$("chart-meta").textContent=tfLabels[tf]+" · "+(activeChartProvider==="OANDA"?"OANDA midpoint candles":"Twelve Data history + live ticks");
  if(!chartHasData)setChartMessage("Loading stored candles…");
  const {data,error}=await supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
    .eq("instrument_symbol",symbol).eq("timeframe",tf)
    .order("observed_at",{ascending:false}).limit(1000);
  // Ignore stale async response if user switched symbol or timeframe mid-flight
  if(reqGen!==chartLoadGeneration||symbol!==selectedSymbol()||tf!==activeTf)return;
  if(error){setChartMessage("Unable to read market candles.<br><small>"+esc(error.message)+"</small>");restoreLiveStreamStatus();return;}
  const storedRows=data||[];
  const hasOanda=storedRows.some(r=>r.raw_metadata?.provider_name==="OANDA");
  activeChartProvider=hasOanda?"OANDA":"Twelve Data";
  if(activeChartProvider==="OANDA"&&liveMarketSocket)closeLiveMarketStream(false);
  const providerRows=storedRows.filter(r=>(r.raw_metadata?.provider_name||"Twelve Data")===activeChartProvider);
  $("chart-symbol").textContent=symbol==="XAUUSD"&&activeChartProvider==="OANDA"?"OANDA:XAUUSD":symbol;
  updateCandleClockProvider();
  const {bars:validBars,rejected,duplicatesRemoved}=validateClosedCandles(providerRows,tf);
  activeSnapshot=buildMarketDataSnapshot({
    symbol,
    timeframe:tf,
    provider:activeChartProvider,
    providerSymbol:route?.providerSymbols?.[activeChartProvider==="OANDA"?"oanda":"twelvedata"]||symbol,
    quoteBasis:route?.quoteBasis||null,
    closedCandles:validBars,
    formingCandle:liveStreamSymbol===symbol?liveCandle:null,
    liveTick:liveStreamSymbol===symbol&&liveLastTickAt?{symbol,price:liveCandle?.close,receivedAtMs:liveLastTickAt}:null,
    rejectedCount:rejected.length,
    duplicatesRemoved,
  });
  if(!activeSnapshot.barCount){
    candleSeries.setData([]);barTimes=[];currentBars=[];localMtfAnalysis=null;updateMtfMatrixUI(null);
    const line=$("candle-clock-line");if(line)line.style.display="none";$("candle-clock-price").textContent="—";
    drawChartOverlays();chartHasData=false;liveChartContext=symbol+"|"+tf;$("chart-price").textContent="—";$("chart-time").textContent="LAST CANDLE: —";
    setChartMessage("No "+esc(activeChartProvider)+" candles are stored for "+esc(symbol)+" on "+esc(tf)+".<br><small>Tap Refresh to request this exact market and timeframe from the selected provider.</small>");
    $("feed-label").textContent="WAITING FOR DATA";restoreLiveStreamStatus();updateAIContextPill();return;
  }
  const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
  candleSeries.setData(series);
  barTimes=series.map(b=>b.time);
  currentBars=activeSnapshot.closedCandles;
  mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);
  runLocalAnalysisForActiveChart(false);
  updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
  if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==tf)chart.timeScale().fitContent();
  chartHasData=true;liveChartContext=symbol+"|"+tf;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=tf;drawChartOverlays();
  const last=activeSnapshot.lastClosedCandle;
  const freshness=activeSnapshot.sourceStatus.toUpperCase();
  const ageSec=activeSnapshot.candleAgeSeconds??0;
  $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date((last.time+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  $("chart-empty").style.display="none";
  $("chart-meta").textContent=tfLabels[tf]+" · "+activeChartProvider+" · "+activeSnapshot.barCount+" closed candles · "+freshness+(rejected.length?` (${rejected.length} invalid skipped)`:"");
  $("feed-label").textContent=priceSourceTrusted?"DATA LINK CONNECTED · PERSONAL USE":"DATA LINK · REFERENCE ONLY";
  $("feed-detail").textContent=activeChartProvider+" · "+freshness.toLowerCase()+" candle ("+ageSec+"s old). Validated "+activeSnapshot.barCount+" closed candles"+(duplicatesRemoved?`, ${duplicatesRemoved} duplicates removed`:"")+(rejected.length?`, ${rejected.length} rejected`:"")+". Historical REST candles; live tick stream is separate.";
  evaluateTrackedSetups(symbol,last,activeSnapshot.isFresh);
  updateAIContextPill();
  restoreLiveStreamStatus();
}
async function syncMarket(symbol,reason="manual",timeframe=null){
  if(!currentSession)return;
  const route=resolveProviderRoute(symbol);
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"){
    // Never call Twelve Data zentrix-price-sync for Binance-routed crypto.
    if(reason!=="analysis"){
      await loadChart();
      connectLiveMarketStream();
      if(reason==="manual")addMessage("assistant","MARKET DATA","Refreshed "+symbol+" ("+route.providerSymbols.binance+") directly from Binance Public Vision ("+route.quoteBasis+"). Zero Twelve Data credits used.");
    }
    return {ok:true,provider:"Binance",providerSymbol:route.providerSymbols.binance,direct:true};
  }
  if(syncInFlight){
    const activeRequest=syncInFlight;
    const completed=await activeRequest;
    if(!completed?.ok)return null;
    const wanted=Array.isArray(timeframe)?timeframe:timeframe?[timeframe]:["1m","5m","1h"];
    const done=Array.isArray(completed.timeframes)?completed.timeframes:completed.timeframe?[completed.timeframe]:[];
    if(completed.symbol===symbol&&wanted.every(tf=>done.includes(tf)))return completed;
    return syncMarket(symbol,reason,timeframe);
  }
  const now=Date.now();
  if(now<syncBlockedUntil){
    $("feed-label").textContent="SYNC PAUSED";
    $("feed-detail").textContent="Twelve Data recently rate-limited this feed. Zentrix is pausing refresh attempts to protect the free API allowance. Existing candles remain available with their original timestamps.";
    return null;
  }
  if(reason==="auto"&&now-lastSyncAttemptAt<60000){
    $("feed-label").textContent="USING STORED CANDLES";
    return {ok:true,cached:true};
  }
  lastSyncAttemptAt=now;
  const btn=$("chart-refresh"),old=btn.textContent;btn.disabled=true;btn.textContent="Syncing…";
  $("feed-label").textContent="UPDATING MARKET DATA";
  syncInFlight=(async()=>{
    try{
      const requestBody=Array.isArray(timeframe)?{symbol,timeframes:timeframe}:timeframe?{symbol,timeframe}:{symbol};
      const {data,error}=await supabase.functions.invoke("zentrix-price-sync",{body:requestBody});
      if(error)throw new Error(error.message||"Market-data request failed");
      if(!data||data.error||data.ok!==true)throw new Error(data?.error==="OANDA_API_TOKEN_MISSING"?"OANDA_API_TOKEN_MISSING":data?.detail||data?.error||data?.note||"Provider did not confirm a successful sync");
      lastSyncAt=Date.now();syncBlockedUntil=0;
      if(reason!=="analysis"){await loadChart();await loadFeedStatus();}
      if(reason==="manual")addMessage("assistant","MARKET DATA","Latest available "+symbol+" candles refreshed from "+(data.provider||"the configured provider")+". "+(data.note||""));
      return data;
    }catch(err){
      const message=err.message||"Unknown error";
      const oandaSetupMissing=message==="OANDA_API_TOKEN_MISSING";
      if(oandaSetupMissing)syncBlockedUntil=0;else syncBlockedUntil=Date.now()+180000;
      $("feed-label").textContent=oandaSetupMissing?"OANDA FEED NEEDS SETUP":"SYNC PAUSED";
      $("feed-detail").textContent=oandaSetupMissing
        ?"Gold is reserved for OANDA:XAUUSD. Add OANDA_API_TOKEN in Supabase Edge Function secrets; no Twelve Data candles or ticks will be substituted for the OANDA feed."
        :"The configured market-data provider refresh failed. Refresh attempts are paused for 3 minutes to protect provider limits: "+message+". Existing candles remain available with their original timestamps.";
      if(reason==="manual")addMessage("assistant","DATA FEED",oandaSetupMissing
        ?"OANDA:XAUUSD is ready for the OANDA feed adapter, but its server-side API token has not been added yet. Add OANDA_API_TOKEN in Supabase Edge Function secrets. Do not paste the token into this chat."
        :"The configured market-data provider could not refresh. Zentrix has paused further requests for 3 minutes to protect provider limits. Existing candles are unchanged.");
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
function restoreLiveStreamStatus(){
 if(!liveMarketSocket||liveMarketSocket.readyState!==WebSocket.OPEN||!liveStreamConnectedAtMs)return false;
 const route=resolveProviderRoute(selectedSymbol());
 const isBinance=activeChartProvider==="Binance"||(route?.browserDirectWs&&route.primaryProvider==="Binance");
 const age=liveLastTickAt?Math.max(0,Math.round((Date.now()-liveLastTickAt)/1000)):null;
 if(isBinance){
  const binSym=route?.providerSymbols?.binance||selectedSymbol();
  if(age===null||age<=30){
   $("feed-label").textContent="LIVE · BINANCE PUBLIC SPOT";
   $("feed-pill").textContent="LIVE · BINANCE";$("feed-pill").className="pill good";
   $("feed-detail").textContent="Binance Public Vision stream · "+binSym+" "+activeTf+(age!==null?" · last update "+age+"s ago":" · connected")+". USDT spot proxy (no API key required).";
  }else{
   $("feed-label").textContent="BINANCE STREAM · NO RECENT KLINE";
   $("feed-pill").textContent="BINANCE · IDLE";$("feed-pill").className="pill warn";
   $("feed-detail").textContent="The Binance WebSocket remains open, but no kline update arrived for "+age+"s. REST candles remain displayed.";
  }
  return true;
 }
 if(age===null){
  $("feed-label").textContent="TWELVE DATA STREAM · WAITING FOR FIRST TICK";
  $("feed-pill").textContent="TWELVE DATA · WAIT";$("feed-pill").className="pill good";
  $("feed-detail").textContent="The secure Twelve Data stream is connected for "+selectedSymbol()+", but no tick has arrived yet. Historical candles remain the reference until the first tick.";
 }else if(age<=30){
  $("feed-label").textContent="LIVE · TWELVE DATA";
  $("feed-pill").textContent="LIVE · TWELVE DATA";$("feed-pill").className="pill good";
  $("feed-detail").textContent="Twelve Data live stream · "+selectedSymbol()+" · last tick "+age+"s ago. Live bid/ask and ticks are reference data, not broker execution prices.";
 }else{
  $("feed-label").textContent="TWELVE DATA STREAM · NO RECENT TICK";
  $("feed-pill").textContent="TWELVE DATA · IDLE";$("feed-pill").className="pill warn";
  $("feed-detail").textContent="The Twelve Data WebSocket remains connected, but its last tick was "+age+"s ago. The chart is not being described as currently ticking; REST snapshots remain the fallback.";
 }
 return true;
}
async function loadFeedStatus(){
  const route=resolveProviderRoute(selectedSymbol());
  if(activeChartProvider==="Binance"||(route?.browserDirectRest&&route.primaryProvider==="Binance")){
    if(restoreLiveStreamStatus())return;
    const snap=activeSnapshot?.symbol===selectedSymbol()&&activeSnapshot?.timeframe===activeTf?activeSnapshot:null;
    const ok=Boolean(snap?.barCount);
    const fresh=Boolean(snap?.isFresh);
    $("feed-pill").textContent=fresh?"BINANCE · PUBLIC SPOT":ok?"BINANCE · "+snap.sourceStatus.toUpperCase():"BINANCE · ERROR";
    $("feed-pill").className="pill "+(fresh?"good":ok?"warn":"bad");
    $("feed-label").textContent=ok?"BINANCE PUBLIC VISION · NO KEY":"BINANCE PUBLIC VISION UNAVAILABLE";
    $("feed-detail").textContent=ok
      ?(route?.note||"Binance Public Vision")+" Active snapshot: "+snap.barCount+" closed candles ("+snap.sourceStatus+"). Zero Twelve Data credits used."
      :"Binance Public Vision data is not currently loaded for "+(route?.providerSymbols?.binance||selectedSymbol())+" "+activeTf+". No Twelve Data BTC/USD fallback is silently substituted.";
    drawChartOverlays();
    return;
  }
  const providerName=activeChartProvider==="OANDA"?"OANDA v20":"Twelve Data";
  let candleQuery=supabase.from("market_data").select("observed_at,quality_status,is_delayed,raw_metadata")
    .eq("instrument_symbol",selectedSymbol()).eq("timeframe",activeTf);
  candleQuery=providerName==="OANDA v20"?candleQuery.filter("raw_metadata->>provider_name","eq","OANDA"):candleQuery;
  const [{data,error},{data:candle,error:candleError}]=await Promise.all([
    supabase.functions.invoke("zentrix-status",{method:"GET"}),
    candleQuery.order("observed_at",{ascending:false}).limit(1).maybeSingle()
  ]);
  if(error){
    priceSourceTrusted=false;
    if(restoreLiveStreamStatus())return;
    $("feed-label").textContent="STATUS CHECK FAILED";
    $("feed-pill").textContent="STATUS UNAVAILABLE";$("feed-pill").className="pill warn";
    $("feed-detail").textContent="ZENTRIX could not retrieve provider status. Existing chart data is not automatically considered fresh.";
    return;
  }
  const providers=data?.providers||[];
  const source=providers.find(p=>p.data_category==="price"&&p.provider===providerName);
  const successAt=source?.last_success_at?Date.parse(source.last_success_at):NaN;
  const successAge=Number.isFinite(successAt)?Date.now()-successAt:Infinity;
  const recent=source?.status==="connected"&&successAge>=0&&successAge<=10*60*1000;
  const candleAge=candle?.observed_at?Date.now()-Date.parse(candle.observed_at):Infinity;
  const candleFresh=Boolean(!candleError&&candle&&candle.quality_status==="valid"&&!candle.is_delayed&&candle.raw_metadata?.closed_candle===true&&candleAge>=0&&candleAge<=(tfMaxAgeMs[activeTf]||120000));
  const providerReady=Boolean(recent&&source?.terms_verified===true);
  priceSourceTrusted=Boolean(providerReady&&candleFresh);
  const ready=priceSourceTrusted;
  $("feed-pill").textContent=ready?"CONNECTED · VERIFIED CANDLE":providerReady?"PROVIDER UP · CANDLE STALE":source?.status==="connected"&&!source?.terms_verified?"PROVIDER TERMS PENDING":source?.status==="connected"?"CONNECTED · SYNC AGED":"NOT CONNECTED";
  $("feed-pill").className="pill "+(ready?"good":providerReady?"warn":source?.status==="connected"?"warn":"bad");
  $("feed-label").textContent=ready?"DATA LINK READY · PERSONAL USE":providerReady?"PROVIDER CONNECTED · SELECTED CANDLE NOT FRESH":source?.status==="connected"&&!source?.terms_verified?"PROVIDER TERMS NOT VERIFIED":source?.status==="connected"?"DATA LINK CONNECTED · SYNC AGED":"DATA LINK NOT CONNECTED";
  $("feed-detail").textContent=ready
    ?providerName+" · "+selectedSymbol()+" "+activeTf+" has a verified closed candle. Personal/internal use only; periodic REST snapshots, not necessarily tick-by-tick streaming."
    :providerReady
      ?"Twelve Data is reachable, but "+selectedSymbol()+" "+activeTf+" has no fresh, verified, closed candle. No trade decision can use this snapshot. Last candle: "+(candle?.observed_at||"not available")+"."
      :source?.status==="connected"
        ?"Provider is connected, but its last successful sync is older than 10 minutes. Stored candles remain reference data until refreshed."
        :providerName+" is not currently confirming a connected price feed. No synthetic prices or candles will be shown.";
  if(restoreLiveStreamStatus())return;
  drawChartOverlays();
}

$("symbol").addEventListener("change",async()=>{closeLiveMarketStream(true);chartHasData=false;latestAnalysis=null;localMtfAnalysis=null;activeSnapshot=null;pinnedCursor=null;$("cursor-hud")?.classList.remove("is-pinned");$("cursor-ask-btn")?.classList.add("hidden");if($("cursor-pin-btn"))$("cursor-pin-btn").textContent="Pin cursor";loadUserDrawings();calculatePosition();subscribeMarketData();await loadChart();if(multiChart?.isActive())multiChart.setAllSymbols(selectedSymbol());await syncMarket(selectedSymbol(),"symbol-change",activeTf);connectLiveMarketStream();updateAIContextPill();scheduleChatSave();});
$("chart-refresh").addEventListener("click",()=>{liveStreamBlocked=false;connectLiveMarketStream();if(multiChart?.isActive())multiChart.refreshAll();syncMarket(selectedSymbol(),"manual",activeTf);});
const AUTO_SYNC_MS=6*60*1000;
setInterval(()=>{
  if(!currentSession||document.visibilityState!=="visible")return;
  const route=resolveProviderRoute(selectedSymbol());
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"){
    if(!liveMarketSocket||liveMarketSocket.readyState!==WebSocket.OPEN)connectLiveMarketStream();
    return;
  }
  if(liveMarketSocket&&liveMarketSocket.readyState===WebSocket.OPEN)return;
  if(Date.now()-lastSyncAt>=AUTO_SYNC_MS)syncMarket(selectedSymbol(),"auto",activeTf);
},15000);
document.addEventListener("visibilitychange",()=>{
  if(!currentSession)return;
  if(document.visibilityState==="hidden"){closeLiveMarketStream(false);return;}
  connectLiveMarketStream();
  if(Date.now()-lastSyncAt>=AUTO_SYNC_MS)syncMarket(selectedSymbol(),"auto",activeTf);
  else loadChart();
});
$("timeframes").addEventListener("click",e=>{const b=e.target.closest("button[data-tf]");if(!b)return;activeTf=b.dataset.tf;liveCandle=null;document.querySelectorAll("#timeframes button").forEach(x=>x.classList.toggle("active",x===b));loadUserDrawings();chartHasData=false;loadChart().then(()=>{const route=resolveProviderRoute(selectedSymbol());if(route?.browserDirectRest&&route.primaryProvider==="Binance"){connectLiveMarketStream();return;}return syncMarket(selectedSymbol(),"timeframe-change",activeTf);}).then(()=>scheduleChatSave());});

function currentTimeframeDrawings(){
 const sym=selectedSymbol();
 const localFrame=localMtfAnalysis?.symbol===sym?localMtfAnalysis.timeframes?.[activeTf]:null;
 const localDrawings=localFrame?.drawings||[];
 const scenarioDrawings=localMtfAnalysis?.symbol===sym&&localMtfAnalysis.active_timeframe===activeTf?(localMtfAnalysis.scenario_drawings||[]):[];
 const serverDrawings=latestAnalysis&&latestAnalysis.symbol===sym?(latestAnalysis.analysis?.timeframes?.[activeTf]?.drawings||[]):[];
 const actionDrawings=aiActionDrawings.filter(d=>d.symbol===sym&&(!d.timeframe||d.timeframe===activeTf));
 const base=localDrawings.length?localDrawings:serverDrawings;
 return [...base,...scenarioDrawings,...plottedSetupDrawings.filter(d=>!d.timeframe||d.timeframe===activeTf),...actionDrawings];
}
function buildAIStructureDrawings(){
 aiStructureDrawings=[];
 const rows=latestAnalysis?.analysis?.ohlc_candles?.[activeTf];
 if(!Array.isArray(rows)||rows.length<12)return {ok:false,reason:"No validated OHLC candle history was returned for "+activeTf+"."};
 const bars=rows.map(r=>({time:Number(r?.[0]),open:Number(r?.[1]),high:Number(r?.[2]),low:Number(r?.[3]),close:Number(r?.[4])})).filter(b=>Number.isFinite(b.time)&&Number.isFinite(b.high)&&Number.isFinite(b.low)&&b.high>=b.low);
 if(bars.length<12)return {ok:false,reason:"Not enough valid candles to confirm swing structure on "+activeTf+"."};
 const highs=[],lows=[];
 for(let i=2;i<bars.length-2;i++){
  const b=bars[i],left=bars.slice(i-2,i),right=bars.slice(i+1,i+3);
  if(left.every(x=>b.high>x.high)&&right.every(x=>b.high>=x.high))highs.push({index:i,time:bars[i].time,price:b.high});
  if(left.every(x=>b.low<x.low)&&right.every(x=>b.low<=x.low))lows.push({index:i,time:bars[i].time,price:b.low});
 }
 const recentHighs=highs.slice(-2),recentLows=lows.slice(-2),last=bars[bars.length-1];
 if(recentHighs.length<2||recentLows.length<2)return {ok:false,reason:"The available candles do not contain two confirmed swing highs and lows. No structure was drawn."};
 const classify=(arr,high)=>{const a=arr[0],b=arr[1];return b.price>a.price?(high?"HH":"HL"):(high?"LH":"LL");};
 const add=(id,type,points,label,color)=>aiStructureDrawings.push({id:"ai-structure-"+activeTf+"-"+id,type,points,label,color});
 const h1=recentHighs[0],h2=recentHighs[1],l1=recentLows[0],l2=recentLows[1];
 add("high-level","horizontal",[{time:h2.time,price:h2.price}],"Swing "+classify(recentHighs,true),"#e7a36c");
 add("low-level","horizontal",[{time:l2.time,price:l2.price}],"Swing "+classify(recentLows,false),"#75cda0");
 add("high-sequence","trendline",[{time:h1.time,price:h1.price},{time:h2.time,price:h2.price}],"","#e7a36c");
 add("low-sequence","trendline",[{time:l1.time,price:l1.price},{time:l2.time,price:l2.price}],"","#75cda0");
 add("high-tag","text",[{time:h2.time,price:h2.price}]," "+classify(recentHighs,true),"#e7a36c");
 add("low-tag","text",[{time:l2.time,price:l2.price}]," "+classify(recentLows,false),"#75cda0");
 return {ok:true,highs:recentHighs,lows:recentLows,last};
}
function drawChartOverlays(){
 if(!overlayCanvas||!overlayCtx)return;
 lastOverlayStats={drawn:0,skipped:0,total:0};
 lastHitBoxes=[];
 const aiList=overlaysEnabled?currentTimeframeDrawings():[];
 const hasAnything=aiList.length||userDrawings.length||aiStructureDrawings.length||plottedSetupDrawings.length||drawingDraft||activeDrawTool||aiDemoDrawings.length;
 if(!hasAnything){
  overlayCanvas.style.display="none";
  overlayCtx.setTransform(1,0,0,1,0,0);
  overlayCtx.clearRect(0,0,overlayCanvas.width,overlayCanvas.height);
  const st=$("chart-overlay-status");if(st)st.textContent="AI LAYERS: OFF";
  return;
 }
 overlayCanvas.style.display="block";
 if(!chart||!candleSeries||!chartHasData)return;
 const host=$("chart"),w=host.clientWidth,h=host.clientHeight,dpr=window.devicePixelRatio||1;if(w<10||h<10)return;
 const backingKey=w+"x"+h+"@"+dpr;
 if(canvasBackingKey!==backingKey){
  overlayCanvas.width=Math.round(w*dpr);overlayCanvas.height=Math.round(h*dpr);
  overlayCanvas.style.width=w+"px";overlayCanvas.style.height=h+"px";canvasBackingKey=backingKey;
 }
 const res=renderOverlays({
  ctx:overlayCtx,
  width:w,
  height:h,
  dpr,
  chart,
  series:candleSeries,
  barTimes,
  stepSeconds:tfSeconds[activeTf]||60,
  aiDrawings:aiList,
  userDrawings,
  extraDrawings:[...aiStructureDrawings,...aiDemoDrawings],
  drawingDraft,
  selectedUserDrawingId,
  enabledLayers,
  overlaysEnabled,
  overlayFilter,
  aiOverlaySelection,
  revealProgress:aiRevealProgress,
  hoveredDrawingId,
 });
 lastOverlayStats={drawn:res.drawn,skipped:res.skipped,total:res.total};
 lastHitBoxes=res.hitBoxes||[];
 lastRenderedIds=res.renderedIds||new Set();
 const st=$("chart-overlay-status");
 if(st)st.textContent=overlaysEnabled?`AI LAYERS: ${res.drawn} DRAWN${res.skipped?` · ${res.skipped} OFF-VIEW`:""}`:"AI LAYERS: HIDDEN";
}
function overlayFollowup(prompt){
 const raw=String(prompt||"").trim(),p=raw.toLowerCase();
 // Chart-display requests are local UI actions; do not send them to Kimi.
 // Longer analytical requests still go through the verified market-data engine.
 if(raw.length>110||/\b(analy[sz]e|analysis|scan|trade|setup|signal|multi[- ]?timeframe|ict|smc|scenario|entry|target|stop loss|market data|ohlc)\b/i.test(raw))return false;
 const show=/\b(show|draw|mark|display)\b/.test(p),why=/\b(why|explain|what does|what is the reason)\b/.test(p),hide=/\b(hide|remove|clear|turn off)\b/.test(p);
 const structures=/\b(structure|structures|important levels|chart levels)\b/.test(p);
 const ob=/\b(order block|ob)\b/.test(p),fvg=/\b(fvg|fair value gap)\b/.test(p),liq=/\b(liquidity|swing high|swing low|eqh|eql|equal high|equal low)\b/.test(p),ind=/\binducement\b/.test(p),pd=/\b(premium|discount|equilibrium)\b/.test(p),ev=/\b(bos|choch|mss|sweep)\b/.test(p),sr=/\b(support|resistance|s\/r|trendline|trend line)\b/.test(p),bear=/\b(bearish|sell)\b/.test(p),bull=/\b(bullish|buy)\b/.test(p);
 if(!(show||why||hide)||!(structures||ob||fvg||liq||ind||pd||ev||sr||/\ball\b/.test(p)))return false;
 if(hide){
  const nextFilter=ob?"not_order_block":fvg?"not_fvg":liq?"not_liquidity":"all";
  const erase=()=>{overlayFilter=nextFilter;if(!ob&&!fvg&&!liq)overlaysEnabled=false;drawChartOverlays();};
  erase();
  addMessage("assistant","ZENTRIX",ob?"Order blocks hidden.":fvg?"FVGs hidden.":liq?"Liquidity lines hidden.":"All AI overlays hidden. Your manual drawings were preserved.");return true;
 }
 overlaysEnabled=true;aiRevealProgress=null;
 aiOverlaySelection=structures?["liquidity","range","fvg","order_block","event","bos_line","sr_zone","trendline","inducement","premium_zone","discount_zone"]:[];
 overlayFilter=structures||/\ball\b/.test(p)?"all":sr?"sr":ob?(bear?"bearish_order_block":bull?"bullish_order_block":"order_block"):fvg?"fvg":liq?"liquidity":ind?"inducement":pd?"premium_discount":"events";
 drawChartOverlays();const shown={...lastOverlayStats};
 const matches=currentTimeframeDrawings().filter(d=>overlayFilter==="all"?true:overlayFilter==="sr"?(d.type==="sr_zone"||d.type==="trendline"):overlayFilter==="bearish_order_block"?d.type==="order_block"&&d.direction==="sell":overlayFilter==="bullish_order_block"?d.type==="order_block"&&d.direction==="buy":overlayFilter==="events"?(d.type==="event"||d.type==="bos_line"):overlayFilter==="premium_discount"?(d.type==="premium_zone"||d.type==="discount_zone"||d.type==="range"):d.type===overlayFilter);
 if(!why&&matches.length&&chartHasData){
  drawChartOverlays();
  animateAIDrawings(raw).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));
 }
 if(why){const lines=matches.slice(0,5).map(d=>(d.label||d.type)+(Number.isFinite(Number(d.priceLow))?" "+d.priceLow+"–"+d.priceHigh:Number.isFinite(Number(d.price))?" at "+d.price:"")+": "+(d.evidence||"No stored evidence.")+" Status: "+(d.status||"unknown")+".");addMessage("assistant","ZENTRIX",lines.length?lines.join("\n\n"):"No matching active structure was marked on "+activeTf+". I will not invent one.");}
 else{
  const savedAt=latestAnalysis?.created_at?" Saved analysis from "+new Date(latestAnalysis.created_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST.":"";
  addMessage("assistant","ZENTRIX",!matches.length?"No matching active drawing was detected on "+activeTf+".":shown.drawn>0?"Drew "+shown.drawn+" of "+matches.length+" structure(s) on "+activeTf+(shown.skipped?" · "+shown.skipped+" outside the current view.":".")+savedAt:"Found "+matches.length+" structure(s) but none could be placed on the loaded "+activeTf+" candles, so nothing was drawn."+savedAt);
 }
 return true;
}

function formatAnalystResponse(raw,symbol,prompt=""){
  const value=String(raw||"").replace(/\\n/g,"\n").replace(/\r/g,"").replace(/\*\*/g,"").replace(/\`/g,"").trim();
  return value||"NO TRADE\n\n- No reliable analyst explanation was returned.\n- Wait for a verified assessment.";
}
function renderMarketEvidence(d){
 const a=d.analysis||{},frames=a.timeframes||{},indicators=a.technical_indicators||{};
 const prov=a.source_validation?.provider||d.provider||"unknown";
 const pSym=a.source_validation?.provider_symbol||d.provider_symbol||d.symbol||selectedSymbol();
 const basis=a.source_validation?.quote_basis||d.quote_basis||null;
 const symLabel=pSym&&pSym!==(d.symbol||selectedSymbol())?`${d.symbol||selectedSymbol()} (${pSym}${basis?" · "+basis:""})`:(d.symbol||selectedSymbol());
 const lines=[symLabel+" — MARKET EVIDENCE","Source: "+prov+" · Data quality: "+(d.data_quality||"unknown")+". This is analysis context, not an automatic trade recommendation."];
 for(const tf of ["1d","4h","1h","30m","15m","5m","1m"]){
  const frame=frames[tf],tech=indicators[tf];if(!frame&&!tech)continue;
  const bias=frame?(frame.direction==="buy"?"bullish":frame.direction==="sell"?"bearish":frame.priorTrend||"mixed"):"unavailable";
  let line=tf.toUpperCase()+": "+bias;
  if(frame?.lastClose!==undefined)line+="; close "+frame.lastClose;
  if(frame?.rangeHigh!==undefined&&frame?.rangeLow!==undefined)line+="; recent range "+frame.rangeLow+"–"+frame.rangeHigh;
  if(tech?.ema){line+="; EMA20/50 "+(tech.ema.ema20??"—")+"/"+(tech.ema.ema50??"—");}
  if(tech?.momentum?.rsi14!==null&&tech?.momentum?.rsi14!==undefined)line+="; RSI14 "+tech.momentum.rsi14;
  if(tech?.momentum?.rsi14_divergence?.status&&tech.momentum.rsi14_divergence.status!=="no_confirmed_divergence")line+="; "+tech.momentum.rsi14_divergence.status;
  if(tech?.momentum?.macd)line+="; MACD histogram "+tech.momentum.macd.histogram;
  if(tech?.volatility?.atr14!==null&&tech?.volatility?.atr14!==undefined)line+="; ATR14 "+tech.volatility.atr14;
  if(tech?.volatility?.adx14!==null&&tech?.volatility?.adx14!==undefined)line+="; ADX14 "+tech.volatility.adx14;
  if(tech?.volatility?.bollinger20_2)line+="; Bollinger range "+tech.volatility.bollinger20_2.lower+"–"+tech.volatility.bollinger20_2.upper;
  if(tech?.breakout_reference?.status)line+="; Donchian "+tech.breakout_reference.status;
  if(tech?.fibonacci_retracement)line+="; rolling Fib 50% "+(tech.fibonacci_retracement.retracement_after_up_move?.["0.5"]??"—");
  if(frame?.bullishMss)line+="; bullish MSS";
  if(frame?.bearishMss)line+="; bearish MSS";
  if(frame?.sweepLow)line+="; low sweep";
  if(frame?.sweepHigh)line+="; high sweep";
  lines.push(line+".");
 }
 lines.push(prov==="Binance"?"Exchange spot volume is present on Binance klines, but CVD, footprint, and order-book flow are not inferred from OHLC candles.":"Volume-derived metrics such as VWAP, OBV and volume profile are not available from the current OHLC-only feed.");
 lines.push("No trade verdict has been forced. Ask for a trade plan or entry assessment if you want that separate evaluation.");
 return lines.join("\n");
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
    if(c.higher_timeframe_alignment!==undefined)checks.push("1H directional bias / 4H context "+(c.higher_timeframe_alignment?"agrees":"is not aligned"));
    if(c.setup_15m_alignment!==undefined)checks.push("15M setup "+(c.setup_15m_alignment?"aligns":"does not align"));
    if(c.entry_5m_alignment!==undefined)checks.push("5M entry "+(c.entry_5m_alignment?"aligns":"does not align"));
    if(c.refinement_1m_alignment!==undefined)checks.push("1M refinement "+(c.refinement_1m_alignment?"aligns":"does not align"));
    if(c.daily_context_conflict)checks.push("1D context conflicts with the 1H directional bias");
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
    for(const tf of ["1h","4h","1d","30m","15m","5m","1m"]){const s=t[tf];if(!s)continue;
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
  return /\b(?:analy[sz]e|analysis|scan|read (?:the )?(?:chart|market)|full (?:market )?analysis|do (?:a )?(?:full )?analysis|chart analysis|scalp(?:ing)? setup|market structure|current structure|current market|market update|market outlook|trade setup|setup candidate|buy signal|sell signal|trading signal|give me a trade|find a trade|entry now|current price|live price|what is xauusd doing|what is btc doing)\b/i.test(prompt)
    || /\b(?:draw|mark|plot)\b.{0,35}\b(?:important\s+)?structure\b/i.test(prompt)
    || /\b(?:what(?:'s| is)?\s+(?:going on|happening|developing)\s+(?:in|with|to)\s+(?:the\s+)?(?:gold|silver|forex|crypto|nasdaq|dow|oil|bitcoin|ethereum|xauusd|xau\/usd|eurusd|gbpusd|usdjpy))\b/i.test(prompt)
    || /\b(?:how(?:'s| is)\s+(?:gold|silver|xauusd|bitcoin|nasdaq|the market)\s+(?:doing|moving|looking))\b/i.test(prompt)
    || /\b(?:gold|silver|xauusd|xau\/usd|nasdaq|bitcoin|ethereum)\s+(?:market\s+)?(?:now|today|right now|update|outlook)\b/i.test(prompt)
    || /\b(buy|sell)\s+(candidate|setup|signal)\b/i.test(prompt)
    || /\b(?:should\s+i\s+)?(?:go|enter|take)\s+(?:for\s+)?(?:long|short|buy|sell)\b/i.test(prompt)
    || /\b(?:where|what|which)\s+(?:is\s+)?(?:the\s+)?(?:long|short)\s+(?:entry|entry\s+point|setup)\b/i.test(prompt)
    || /\b(?:at\s+)?(?:what\s+)?point\b.{0,30}\b(?:should\s+i\s+)?(?:i\s+)?(?:go|enter|take)\b.{0,12}\b(?:for\s+)?(?:long|short)\b/i.test(prompt)
    || /\bshould\s+i\b.{0,20}\b(?:go|enter|take)\b.{0,12}\b(?:for\s+)?(?:long|short)\b/i.test(prompt)
    || /\b(?:long|short)\s+(?:now|entry|setup|position)\b/i.test(prompt);
}
function isChartActionFollowup(prompt,priorMessages,symbol){
  const action=/\b(?:do it for me|you do it|handle it|draw it|mark it|put it on the chart|draw (?:the )?(?:chart|levels|analysis)|mark (?:the )?(?:chart|levels|analysis)|show (?:the )?(?:analysis|levels|drawings))\b/i.test(prompt);
  if(!action)return false;
  const hasRecentChartContext=priorMessages.some(message=>
    isMarketAnalysisPrompt(message) ||
    /\b(?:chart|candles?|xauusd|xau\/usd|gold|silver|forex|nasdaq|ict|smc|liquidity|order block|fvg|bsl|ssl|equilibrium)\b/i.test(message)
  );
  return hasRecentChartContext || Boolean(latestAnalysis&&latestAnalysis.symbol===symbol);
}
function isLiveChartQuestion(prompt){
  return /\b(?:can|could|do|does)\s+(?:you|zentrix)\s+(?:read|see|view|access|check)\b/i.test(prompt)
    && /\b(?:live|current|real[- ]time)\b/i.test(prompt)
    && /\b(?:chart|market|xauusd|xau\/usd|btcusd|ethusd|btc|eth)\b/i.test(prompt);
}
async function getChartAccessAnswer(symbol){
  const route=resolveProviderRoute(symbol);
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"){
    const snap=activeSnapshot?.symbol===symbol&&activeSnapshot?.timeframe===activeTf?activeSnapshot:null;
    if(!snap?.barCount)return "Binance Public Vision data for "+route.providerSymbols.binance+" ("+activeTf+") is not loaded yet. Click Refresh to load it; I will not substitute Twelve Data BTC/USD.";
    const lastTime=snap.latestCandleTime?new Date(snap.latestCandleTime*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
    return "Yes. I am reading "+symbol+" via Binance Public Vision "+route.providerSymbols.binance+" ("+route.quoteBasis+") on "+activeTf.toUpperCase()+". Status: "+snap.sourceStatus.toUpperCase()+". Latest price: "+formatPrice(snap.latestPrice)+" ("+snap.latestPriceKind.replace(/_/g," ")+"), "+snap.barCount+" closed candles, latest timestamp "+lastTime+". Note: quote basis is USDT spot proxy, not USD spot.";
  }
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
  const maxAge=tfMaxAgeMs[activeTf]||120000;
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
  const symbol=selectedSymbol();
  const priorUserMessages=[...document.querySelectorAll(".chat-message.user .message-body")].map(el=>el.textContent.trim()).filter(Boolean);
  const priorMessages=priorUserMessages;
  const previousTradingIntent=[...priorMessages].reverse().find(text=>/\b(?:long|short)\b/i.test(text)&&/\b(?:go|enter|take|should|point|entry|position)\b/i.test(text));
  const isBareSymbol=/^[A-Z0-9._/-]{3,24}$/i.test(prompt.trim())&&Array.from($("symbol").options).some(option=>option.value.toUpperCase()===prompt.trim().toUpperCase());
  const effectivePrompt=isBareSymbol&&previousTradingIntent?previousTradingIntent+" Asset: "+symbol:prompt;
  const chartAccessQuestion=isLiveChartQuestion(prompt);
  const feedProbeQuestion=isFeedProbePrompt(prompt);
  const chartActionFollowup=isChartActionFollowup(prompt,priorMessages,symbol);
  const marketMode=!chartAccessQuestion&&!feedProbeQuestion&&(isMarketAnalysisPrompt(prompt)||isMarketAnalysisPrompt(effectivePrompt)||chartActionFollowup);
  const analysisRequestPrompt=chartActionFollowup?"Continue the previous chart analysis for "+symbol+". Reassess the current evidence and respond to this follow-up without adding unrelated chart annotations. User request: "+prompt:effectivePrompt;
 const wantsExplicitSMC=/\b(ict|smc|smart money|inner circle trader|liquidity sweep|order block|fvg|fair value gap|bos|mss|premium discount)\b/i.test(effectivePrompt);
 const methodology=/\b(fibonacci|fib retracement|elliott|harmonic|wyckoff|volume profile|vwap|moving average|ema|rsi|macd|adx|atr|bollinger|donchian|breakout|mean reversion|momentum|trend following|price action|trendline|trend analysis|scalping|swing trading)\b/i.test(effectivePrompt);
 const wantsChartDraw=/\b(draw|mark|plot|annotate|show on (?:the )?chart|put on (?:the )?chart)\b/i.test(effectivePrompt);
 const explicitTradeDecision=/\b(?:should i (?:buy|sell|enter|trade)|trade plan|trade setup|setup candidate|buy signal|sell signal|buy candidate|sell candidate|entry (?:plan|level|price)|stop loss|take profit|long or short|go long|go short|enter (?:long|short)|is this a good trade|find (?:me )?a trade|trade opportunity|where (?:should|would) i enter)\b/i.test(effectivePrompt);
 const useStructuralTradeGate=wantsExplicitSMC;
 const analysisMethod=wantsExplicitSMC?"ICT/SMC (explicitly requested)":methodology?"User-requested method (use only evidence available)": "Adaptive price-action analysis (choose relevant evidence; do not force ICT/SMC)";
  addMessage("user","YOU",prompt);
  // 1. Direct verified chart-action execution (draw 1:3 setup, annotations, TF/symbol switch, clear, candle read)
  const classified=classifyUserIntent(prompt,{bias:localMtfAnalysis?.direction||latestAnalysis?.analysis?.direction||"none"});
  if(["draw_trade_setup","add_annotation","remove_drawing","change_timeframe","switch_symbol","read_candle_data"].includes(classified.intent)){
    const actionResult=executeChartAction(classified,{
      getSnapshot:()=>{
        const mcSnap=multiChart?.isActive()?multiChart.getActiveSnapshot():null;
        if(mcSnap?.snapshot)return mcSnap.snapshot;
        if(activeSnapshot&&activeSnapshot.symbol===symbol&&activeSnapshot.timeframe===activeTf)return activeSnapshot;
        const r=resolveProviderRoute(symbol);
        return currentBars.length?buildMarketDataSnapshot({
          symbol,timeframe:activeTf,provider:activeChartProvider,
          providerSymbol:r?.providerSymbols?.[activeChartProvider==="Binance"?"binance":activeChartProvider==="OANDA"?"oanda":"twelvedata"]||symbol,
          quoteBasis:r?.quoteBasis||null,
          closedCandles:currentBars,formingCandle:liveCandle
        }):null;
      },
      getActiveAnalysis:()=>localMtfAnalysis?.symbol===symbol?localMtfAnalysis:null,
      getPinnedCursor:()=>pinnedCursor,
      changeTimeframe:(tf)=>{
        const btn=document.querySelector(`#timeframes button[data-tf="${tf}"]`);
        if(!btn)return false;
        btn.click();
        return activeTf===tf;
      },
      switchSymbol:(sym)=>{
        const sel=$("symbol");
        if(!sel||![...sel.options].some(o=>o.value===sym))return false;
        sel.value=sym;
        sel.dispatchEvent(new Event("change"));
        return sel.value===sym;
      },
      clearDrawings:(target)=>{
        let removed=0;
        if(target==="manual"){removed=userDrawings.length;userDrawings=[];saveUserDrawings();drawChartOverlays();return {removed,preservedManual:false};}
        if(target==="setups"){removed=aiActionDrawings.filter(d=>d.type==="rr_box").length+plottedSetupDrawings.length;aiActionDrawings=aiActionDrawings.filter(d=>d.type!=="rr_box");plottedSetupDrawings=[];drawChartOverlays();scheduleChatSave();return {removed,preservedManual:true};}
        removed=aiActionDrawings.length+aiStructureDrawings.length+plottedSetupDrawings.length;
        aiActionDrawings=[];aiStructureDrawings=[];plottedSetupDrawings=[];aiOverlaySelection=[];
        if(target==="all_ai"){overlaysEnabled=false;const btn=$("ai-layers-toggle");if(btn){btn.textContent="OFF";btn.classList.remove("active");}}
        drawChartOverlays();multiChart?.redrawOverlays();scheduleChatSave();
        return {removed,preservedManual:true};
      },
      addAIDrawing:(drawing)=>{
        if(!drawing?.id)return {verifiedInState:false,renderedOnCanvas:false};
        if(drawing.type==="rr_box"){
          aiActionDrawings=aiActionDrawings.filter(d=>!(d.symbol===drawing.symbol&&d.timeframe===drawing.timeframe&&d.type==="rr_box"&&d.source==="ai_action"));
        }
        aiActionDrawings.push(drawing);
        overlaysEnabled=true;
        const toggleBtn=$("ai-layers-toggle");if(toggleBtn){toggleBtn.textContent="ON";toggleBtn.classList.add("active");}
        if(drawing.layer&&!enabledLayers.has(drawing.layer)){
          enabledLayers.add(drawing.layer);
          document.querySelector(`[data-ai-layer="${drawing.layer}"]`)?.classList.add("active");
        }
        drawChartOverlays();
        const verifiedInState=aiActionDrawings.some(d=>d.id===drawing.id);
        const renderedOnCanvas=lastRenderedIds.has(drawing.id);
        scheduleChatSave();
        return {verifiedInState,renderedOnCanvas};
      },
    });
    if(actionResult){
      const el=addMessage("assistant",actionResult.title||"ZENTRIX ACTION",actionResult.message);
      el.classList.add(actionResult.ok?"action-receipt-ok":"action-receipt-fail");
      setAnalysisStage(actionResult.ok?"Chart action verified":"Chart action rejected",false);
      busy=false;$("send-analysis").disabled=false;
      return;
    }
  }
  if(!chartActionFollowup&&overlayFollowup(prompt)){busy=false;$("send-analysis").disabled=false;return;}
  const wait=addMessage("assistant","ZENTRIX",marketMode?"Checking market data and preparing analysis…":feedProbeQuestion?"Checking the alternate market-data feed…":"Preparing a response…");wait.classList.add("is-loading");setAnalysisStage(marketMode?"Checking market data…":"Preparing response…",true);if(marketMode)setThinkingStep("data");
  try{
    if(chartAccessQuestion){wait.querySelector(".message-body").textContent=await getChartAccessAnswer(symbol);return;}
    if(feedProbeQuestion){
      const {data,error}=await supabase.functions.invoke("zentrix-biquote-test",{body:{}});
      if(error||data?.error){wait.querySelector(".message-body").textContent="BiQuote diagnostic could not complete: "+(data?.detail||data?.error||error?.message||"Unknown error");return;}
      const q=data.quote||{}, h=data.health||{}, c=data.candles||{};
      const stamp=q.timestamp?new Date(q.timestamp).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not supplied";
      const price=q.mid!==null&&q.mid!==undefined?String(q.mid):"unavailable";
      wait.querySelector(".message-body").textContent="BIQUOTE TEST — "+(q.live_check==="fresh_quote"?"FRESH QUOTE CONFIRMED":"NO FRESH QUOTE — STALE OR UNAVAILABLE")+"\nHealth service: "+(h.status||"unknown")+"; checked "+(h.timestamp||"timestamp unavailable")+"\nXAUUSD mid: "+price+"; bid: "+(q.bid??"—")+"; ask: "+(q.ask??"—")+"; spread: "+(q.spread??"—")+"\nQuote timestamp: "+stamp+"; age: "+(q.age_seconds===null?"unknown":q.age_seconds+" seconds")+"; source: "+(q.source||"not identified")+"\nMarket state: "+(q.market_state||"not supplied")+"\n1m candles returned: "+(c.returned??0)+"; latest: "+(c.latest_open_time||"unavailable")+"\n\nRead-only diagnostic only. A healthy service does not mean a live market quote. BiQuote prices are indicative, may differ from OANDA:XAUUSD, and are not approved for trading decisions.";
      return;
    }
    const activeRoute=resolveProviderRoute(symbol);
    const useDirectBinance=Boolean(marketMode&&activeRoute?.browserDirectRest&&activeRoute.primaryProvider==="Binance");
    let data=null;
    if(marketMode){
       aiStructureDrawings=[];
       aiOverlaySelection=[];
       overlaysEnabled=false;
       drawChartOverlays();
       const requiredFrames=["1m","5m","15m","30m","1h","4h","1d"];
       if(useDirectBinance){
         setAnalysisStage("Loading all seven "+activeRoute.providerSymbols.binance+" timeframes from Binance Public Vision…",true);
         wait.querySelector(".message-body").textContent="Fetching unified 7-timeframe Binance Public Vision snapshot ("+activeRoute.providerSymbols.binance+", "+activeRoute.quoteBasis+")…";
         const results=await Promise.all(requiredFrames.map(async tf=>{
           try{
             const res=await fetchBinanceCandles(symbol,tf,250);
             return {tf,res};
           }catch(err){
             return {tf,res:{ok:false,error:err?.message||"network error"}};
           }
         }));
         const tfBars={};
         let activeFetch=null;
         const failedTfs=[];
         for(const {tf,res} of results){
           if(res?.ok&&res.closedCandles?.length){
             tfBars[tf]=res.closedCandles;
             mtfBarsCache[symbol+":"+tf]=res.closedCandles.slice(-180);
             if(tf===activeTf)activeFetch=res;
           }else{
             failedTfs.push(tf+" ("+(res?.error||"unavailable")+")");
           }
         }
         if(!activeFetch?.ok||!activeFetch.closedCandles?.length){
           wait.querySelector(".message-body").textContent="Binance Public Vision failed for active timeframe "+activeTf+" ("+(activeFetch?.error||"no valid candles")+"). Analysis aborted — ZENTRIX will NOT substitute Twelve Data BTC/USD because quote basis and candle history differ.";
           return;
         }
         // Sync active chart series + activeSnapshot with the exact same Binance fetch fed into MTF & AI
         activeChartProvider="Binance";
         const liveTickFresh=liveStreamSymbol===symbol+"|"+activeTf&&liveLastTickAt&&(Date.now()-liveLastTickAt<=30_000)&&Number.isFinite(liveCandle?.close);
         activeSnapshot=buildMarketDataSnapshot({
           symbol,timeframe:activeTf,provider:"Binance",
           providerSymbol:activeFetch.providerSymbol,
           quoteBasis:activeFetch.quoteBasis,
           closedCandles:activeFetch.closedCandles,
           formingCandle:liveCandle&&liveCandle.time>=activeFetch.closedCandles.at(-1).time?liveCandle:activeFetch.formingCandle,
           liveTick:liveTickFresh?{symbol,price:liveCandle.close,receivedAtMs:liveLastTickAt}:null,
           rejectedCount:activeFetch.rejected,
         });
         const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
         candleSeries?.setData(series);
         barTimes=series.map(b=>b.time);
         currentBars=activeSnapshot.closedCandles;
         chartHasData=true;liveChartContext=symbol+"|"+activeTf;
         $("chart-symbol").textContent=symbol+" · "+activeFetch.providerSymbol;
         $("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=activeTf;
         $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
         $("chart-meta").textContent=tfLabels[activeTf]+" · Binance Public Spot · "+activeSnapshot.barCount+" closed candles · USDT proxy";
         $("chart-empty").style.display="none";
         updateCandleClockProvider();updateCandleClockAnchor();updateAIContextPill();
         setThinkingStep("structure");
         localMtfAnalysis=analyzeMultiTimeframe(symbol,tfBars,{activeTimeframe:activeTf,skipFreshness:false});
         if(failedTfs.length){
           localMtfAnalysis.missing_timeframes=[...new Set([...(localMtfAnalysis.missing_timeframes||[]),...failedTfs])];
         }
         data=buildSnapshotAnalysisPayload(activeSnapshot,localMtfAnalysis,tfBars);
         wait.querySelector(".message-body").textContent=failedTfs.length
           ?"Binance snapshot loaded with missing timeframe(s): "+failedTfs.join(", ")+". Running transparent analysis on verified Binance candles only…"
           :"All seven "+activeRoute.providerSymbols.binance+" timeframes loaded from Binance Public Vision. Zero Twelve Data / Supabase BTC/USD mixed.";
       }else{
         setAnalysisStage("Refreshing all seven timeframes for "+symbol+"…",true);
         wait.querySelector(".message-body").textContent="Checking and refreshing the required timeframe set…";
         // Refresh one timeframe at a time. A seven-timeframe batch can overload
         // free-tier providers and fail as a whole even when most candle sets are valid.
         const syncResults=[];
         for(const tf of requiredFrames){
           setAnalysisStage("Refreshing "+tf+" candles for "+symbol+"…",true);
           const result=await syncMarket(symbol,"analysis",[tf]);
           if(!result){
             wait.querySelector(".message-body").textContent="Market data refresh failed at "+tf+". No stale candle data was used and no trade decision was generated. Check the provider status above, then refresh this timeframe and retry.";
             return;
           }
           syncResults.push(result);
         }
         wait.querySelector(".message-body").textContent=syncResults.every(x=>x.cached)?"All required timeframe candles were already fresh.":"All seven timeframe refreshes completed successfully.";
         await loadChart();await loadFeedStatus();
       }
     }
    setAnalysisStage(marketMode?"Building the market narrative and checking timeframe evidence…":"Generating the answer…",true);wait.classList.add("is-loading");if(marketMode&&!useDirectBinance)setThinkingStep("structure");
    if(!marketMode){
      const recent=[...document.querySelectorAll(".chat-message:not(.is-loading)")].slice(-13,-1).map(node=>{
        const role=node.classList.contains("user")?"USER":"ZENTRIX";
        return role+": "+(node.querySelector(".message-body")?.textContent||"").trim();
      }).filter(line=>line.length>6&&!/could not respond|request failed safely|couldn.t reply just now|Preparing a response/i.test(line)).join("\n");
      const conversationPrompt="You are ZENTRIX, a clear and careful AI assistant inside a private trading workspace. Answer the user's exact question naturally and directly. Use the conversation context below. Do not invent live prices, market data, news, broker information or trading signals. If the user asks for current market analysis, tell them to request Analyse so the verified market-data engine can run. Never claim to place trades or monitor continuously.\n\nRECENT CONVERSATION:\n"+recent+"\n\nUSER QUESTION:\n"+effectivePrompt;
      const answer=await askOpenRouter(conversationPrompt,symbol,partial=>{
        const body=wait.querySelector(".message-body");body.textContent=partial;$("chat-log").scrollTop=$("chat-log").scrollHeight;
      });
      wait.querySelector(".message-body").innerHTML=formatMessageHtml(answer);
      return;
    }
    if(!useDirectBinance){
      const invoked=await supabase.functions.invoke("zentrix-analyze",{body:{symbol,prompt:analysisRequestPrompt,mode:"market",skip_ai:true}});
      data=invoked.data;
      const error=invoked.error;
      if(error||data?.error){
        let message=data?.detail||data?.error||error?.message||"Unknown error";
        if(error?.context&&typeof error.context.json==="function"){
          try{const body=await error.context.json();message=body?.instruction||body?.error||body?.message||message;}catch(_){}
        }
        wait.querySelector(".message-body").textContent=marketMode ? ("I couldn’t complete the market analysis: "+message) : ("I couldn’t reply just now: "+message+". Please try again.");
        return;
      }
    }
    if(marketMode){
      setThinkingStep("mtf");
      const consistency=activeSnapshot?assertDataConsistency(activeSnapshot,data):{consistent:true,reasons:[]};
      if(!consistency.consistent){
        wait.querySelector(".message-body").textContent="ANALYSIS REJECTED — CHART & ANALYSIS DATA MISMATCH\n\n- "+consistency.reasons.join("\n- ")+"\n\nNo mixed-provider analysis, drawings, or AI explanation were produced. Refresh the chart and retry once both use the exact same provider, symbol, quote basis, and candle series.";
        setAnalysisStage("Analysis rejected (data mismatch)",false);
        return;
      }
      latestAnalysis={...data,stale:false};
      const srvCandles=data?.analysis?.ohlc_candles||{};
      if(Object.keys(srvCandles).length){
        for(const tf of TIMEFRAME_ORDER){
          if(Array.isArray(srvCandles[tf])&&srvCandles[tf].length){
            mtfBarsCache[symbol+":"+tf]=srvCandles[tf].map(r=>Array.isArray(r)?{time:Number(r[0]),open:Number(r[1]),high:Number(r[2]),low:Number(r[3]),close:Number(r[4])}:r);
          }
        }
        if(!useDirectBinance){
          localMtfAnalysis=analyzeMultiTimeframe(symbol,srvCandles,{activeTimeframe:activeTf,skipFreshness:false});
        }
        updateMtfMatrixUI(localMtfAnalysis);
        renderJournal();
      }
      overlaysEnabled=wantsChartDraw||overlaysEnabled;
      aiOverlaySelection=[];
      if(wantsChartDraw){
        if(/\b(bsl|ssl|liquidity|buy[- ]side|sell[- ]side)\b/i.test(effectivePrompt))aiOverlaySelection.push("liquidity");
        if(/\b(equilibrium|\beq\b|premium|discount|dealing range)\b/i.test(effectivePrompt))aiOverlaySelection.push("range","premium_zone","discount_zone");
        if(/\b(fvg|fair value gap|imbalance)\b/i.test(effectivePrompt))aiOverlaySelection.push("fvg");
        if(/\b(order block|\bob\b)\b/i.test(effectivePrompt))aiOverlaySelection.push("order_block");
        if(/\b(bos|choch|mss|market structure shift|break of structure)\b/i.test(effectivePrompt))aiOverlaySelection.push("event");
      }
      overlayFilter="all";
      drawChartOverlays();
      // The AI cursor is an operator: it moves only when the user explicitly asks for chart markings.
      if(wantsChartDraw){
        const genericStructure=/\b(?:draw|mark|plot)\b.{0,35}\b(?:important\s+)?structure\b/i.test(effectivePrompt);
        if(genericStructure){
          aiOverlaySelection=["__ai_structure_only__"];
          const built=buildAIStructureDrawings();
          if(built.ok){
            drawChartOverlays();
            animateAIDrawings(effectivePrompt).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));
          }else{
            drawChartOverlays();
            addMessage("assistant","CHART DRAWING","I couldn't draw a reliable structure on "+activeTf+": "+built.reason);
          }
        }else{drawChartOverlays();animateAIDrawings(effectivePrompt).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));}
      }
    }
    let aiText=String(data.analyst_response||"").trim();
    const confirmations=data.analysis?.confirmations||{};
    const dataGateFailed=data.data_quality!=="verified";
    const newsGateFailed=confirmations.news_calendar_fresh!==true||confirmations.high_impact_news_clear!==true;
    if(explicitTradeDecision&&(dataGateFailed||newsGateFailed)){
      data.ai_status="trade_gated";
    }else try{
      setThinkingStep("ai");
      setAnalysisStage(selectedAIModelName()+" is explaining the verified market structure…",true);
      const compactTimeframes=Object.fromEntries(Object.entries(data.analysis?.timeframes||{}).map(([k,v])=>{
        if(!v||typeof v!=="object")return [k,v];
        const {drawings:_omitDrawings,...rest}=v;
        return [k,rest];
      }));
      const promptEvidence={...data,analysis:{...(data.analysis||{}),timeframes:compactTimeframes}};
      const analystPrompt="You are ZENTRIX, a professional, chart-aware multi-methodology market analyst. The deterministic engine output is the factual evidence available to you, not a mandate to use ICT/SMC in every answer. Unless ICT/SMC was explicitly requested, the engine's top-level decision, grade and score describe only its separately reported ICT/SMC structural filter; they are not universal trade verdicts or confidence scores for other methods. Selected analysis approach: "+analysisMethod+". If the user explicitly requested a methodology, use that methodology; otherwise choose the most relevant approach from the supplied evidence and clearly state limitations. Never invent prices, candles, volume, order flow, news, indicators, entries, stops, targets or broker specifications. Separate broad market context from trade qualification. Use 1H for directional context, 4H/1D for broader context, 15M for setup, 5M for entry context and 1M for refinement when the question concerns intraday trading; do not force all timeframes into unrelated questions. Do not dump every calculated level. Mention only levels that materially affect the current narrative. BSL, SSL, equilibrium, premium/discount, FVG and order blocks are optional concepts: include them only when relevant to the request and supported by the data. A market analysis must explain trend/condition, what price is doing, key evidence, bullish and bearish scenarios, invalidation and what would change the view. If asked to draw important structure without naming a method, identify confirmed swing highs and lows and their HH/HL/LH/LL sequence from supplied OHLC; do not default to BSL/SSL, equilibrium, premium/discount or every ICT label. Chart annotations must be few, directly supported by candle timestamps and prices, and limited to the active chart timeframe. For general market analysis, do not force a BUY/SELL/NO TRADE verdict; explain market condition, evidence, scenarios and invalidation naturally. Only provide a trade qualification when the user explicitly asks for an entry, setup or trade decision. For an explicit ICT/SMC trade request, respect the deterministic ICT/SMC structural filter: never upgrade its NO_TRADE or INSUFFICIENT_DATA result; WATCH is only a candidate, never an entry instruction. For an adaptive or non-ICT methodology, the ICT/SMC filter is only one evidence family and is not a universal veto: assess the requested or best-fit method using the actual supplied indicators and OHLC evidence. Regardless of method, never describe an actionable candidate unless data_quality is verified, the news calendar is fresh, and the high-impact news window is clear. If those data/news gates fail, provide market context only and explicitly withhold a trade candidate. No broker-accurate lot size is available unless a verified broker specification is supplied. Use supplied technical_indicators when relevant; never invent indicator values. Never invent trade prices. Identify exact missing or stale timeframes. Always state the exact data source and quote basis when provider_symbol differs from symbol (e.g. BTCUSDT USDT spot proxy). Never output raw JSON or internal variable names.";
      const fullAnalysisPrompt=analystPrompt+"\n\nAUTHORITATIVE DETERMINISTIC ENGINE OUTPUT (JSON; use only these facts):\n"+JSON.stringify(promptEvidence);
      aiText=await askOpenRouter(fullAnalysisPrompt,symbol,partial=>{
        const body=wait.querySelector(".message-body");body.textContent=partial;$("chat-log").scrollTop=$("chat-log").scrollHeight;
      });
      data.ai_status="available";
    }catch(providerError){
      data.ai_status="openrouter_unavailable";
      console.warn("OpenRouter explanation failed; retaining deterministic engine explanation",providerError);
    }
    const engineVerdict=String(data.decision||"NO_TRADE").toUpperCase()==="WATCH"?"ICT/SMC FILTER — WATCH / POTENTIAL STRUCTURAL SETUP; NOT AN ENTRY INSTRUCTION.":String(data.decision||"NO_TRADE").toUpperCase()==="INSUFFICIENT_DATA"?"ICT/SMC FILTER — INSUFFICIENT DATA.":"ICT/SMC FILTER — NO STRUCTURAL CANDIDATE.";
    const methodGateMessage=dataGateFailed
      ?"NO ACTIONABLE TRADE — validated market data is not fully verified across the required timeframes."
      :newsGateFailed
        ?"NO ACTIONABLE TRADE — the economic calendar is not confirmed fresh and clear of high-impact events."
        :data.ai_status==="openrouter_unavailable"
          ?"AI METHOD REVIEW UNAVAILABLE — the selected model did not complete an assessment, so no actionable recommendation is available."
          :"METHOD-SPECIFIC REVIEW — the AI may assess the requested or best-fit method from supplied evidence. No broker-verified position size is available.";
    const responseText=aiText
      ? (marketMode
        ? (explicitTradeDecision
          ? (useStructuralTradeGate
            ? engineVerdict+"\n\n"+formatAnalystResponse(aiText,symbol,prompt)+"\n\nThe ICT/SMC structural filter applies because you explicitly requested ICT/SMC."
            : (dataGateFailed||newsGateFailed?methodGateMessage+"\n\n"+renderMarketEvidence(data):methodGateMessage+"\n\n"+formatAnalystResponse(aiText,symbol,prompt)))
          : formatAnalystResponse(aiText,symbol,prompt))
        : aiText)
      : (marketMode&&!explicitTradeDecision?renderMarketEvidence(data):useStructuralTradeGate?renderAnalysis(data):methodGateMessage+"\n\n"+renderMarketEvidence(data));
    wait.querySelector(".message-body").innerHTML=formatMessageHtml(responseText);
    if(marketMode&&data.ai_status==="openrouter_unavailable")wait.querySelector(".message-body").innerHTML+="<p class=\"message-note\">AI explanation service: "+esc(selectedAIModelName()+" is unavailable; deterministic chart analysis is shown.")+"</p>";
  }catch(err){wait.querySelector(".message-body").textContent=(marketMode?"NO TRADE — request failed safely: ":"The selected AI model could not respond: ")+(err.message||"Unknown error");}
  finally{
    if(voiceReplyPending){
      const spoken=wait.querySelector(".message-body")?.textContent?.trim();
      if(spoken&&"speechSynthesis" in window){window.speechSynthesis.cancel();const utterance=new SpeechSynthesisUtterance(spoken);utterance.lang="en-IN";window.speechSynthesis.speak(utterance);}
      voiceReplyPending=false;
    }
    aiDemoDrawings=[];drawChartOverlays();scheduleChatSave();busy=false;$("send-analysis").disabled=false;wait.classList.remove("is-loading");setThinkingStep(null);setAnalysisStage("Ready for the next request",false);
  }
}
$("chat-form").addEventListener("submit",e=>{e.preventDefault();const p=$("prompt").value.trim();if(!p)return;activeRecognition?.stop();$("prompt").value="";runAnalysis(p);});
$("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("chat-form").requestSubmit();}});

const calcDefaults={
 XAUUSD:{contract:100,pip:0.01,step:0.01,min:0.01,quote:"USD",note:"Gold · 100 oz standard-lot illustration"},
 XAGUSD:{contract:5000,pip:0.001,step:0.01,min:0.01,quote:"USD",note:"Silver · illustrative 5,000 oz contract"},
 EURUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 GBPUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 AUDUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 NZDUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 USDJPY:{contract:100000,pip:0.01,step:0.01,min:0.01,quote:"JPY",note:"USDJPY · pip value converted using latest chart price"},
 BTCUSD:{contract:1,pip:1,step:0.001,min:0.001,quote:"USD",note:"Crypto · illustrative 1-unit contract"},
 ETHUSD:{contract:1,pip:0.1,step:0.001,min:0.001,quote:"USD",note:"Crypto · illustrative 1-unit contract"}
};
const calcVal=id=>$("calc-"+id)?.value??"";
const calcNum=id=>Number(calcVal(id));
const fmt=(v,n=2)=>Number.isFinite(v)?v.toLocaleString("en-IN",{maximumFractionDigits:n}):"—";
function calcChartPrice(){const v=Number(($("chart-price")?.textContent||"").replace(/,/g,""));return Number.isFinite(v)&&v>0?v:NaN;}
function calculatePosition(){
 const symbol=selectedSymbol(),spec=calcDefaults[symbol],balance=calcNum("balance"),riskPct=calcNum("risk"),distance=calcNum("stop-distance");
 $("calc-market-name").textContent=symbol;
 $("calc-market-spec").textContent=spec?spec.note+" · Illustrative only; not verified against your broker.":"No configured contract preset for this market.";
 $("calc-risk-amount").textContent=balance>0&&riskPct>0?"$"+fmt(balance*riskPct/100,2):"—";
 if(!spec||balance<=0||riskPct<=0||riskPct>5||distance<=0){
  $("calc-lots").textContent="—";$("calc-risk-actual").textContent="—";$("calc-pip-value").textContent="—";
  $("calc-lot-detail").textContent=!spec?"Lot calculation unavailable: contract specification not configured.":"Enter a valid stop distance and account balance.";
  return;
 }
 let conversion=1;
 if(spec.quote==="JPY"){const px=calcChartPrice();if(!Number.isFinite(px)){ $("calc-lots").textContent="—";$("calc-lot-detail").textContent="Waiting for a fresh USDJPY price for pip-value conversion.";return;}conversion=1/px;}
 const pipValue=spec.contract*spec.pip*conversion,cashRisk=balance*riskPct/100,rawLots=cashRisk/(distance*pipValue);
 const lots=Math.floor(rawLots/spec.step+1e-9)*spec.step,rounded=Number(lots.toFixed(6)),actual=rounded*distance*pipValue;
 $("calc-lots").textContent=rounded>=spec.min?fmt(rounded,3):"NO VALID LOT";
 $("calc-risk-actual").textContent="$"+fmt(actual,2);$("calc-pip-value").textContent="$"+fmt(pipValue,4);
 $("calc-lot-detail").textContent=rounded>=spec.min?"Illustrative estimate only · assumed risk "+fmt(riskPct,2)+"% · "+fmt(rounded*spec.contract,2)+" assumed units/contracts. No broker is connected; do not use this as a live order size.":"Illustrative size is below the assumed minimum lot of "+spec.min+" lot. Broker settings are not verified.";
}
const calcProfileKey="zentrix_calc_profile_v1";
try{
 const saved=JSON.parse(localStorage.getItem(calcProfileKey)||"{}");
 if(Number.isFinite(Number(saved.balance))&&Number(saved.balance)>0)$("calc-balance").value=String(saved.balance);
 if(Number.isFinite(Number(saved.risk))&&Number(saved.risk)>0&&Number(saved.risk)<=5)$("calc-risk").value=String(saved.risk);
}catch(_){}
function saveCalcProfile(){
 try{localStorage.setItem(calcProfileKey,JSON.stringify({balance:calcNum("balance"),risk:calcNum("risk")}));}catch(_){}
}
["balance","risk"].forEach(id=>$("calc-"+id)?.addEventListener("input",()=>{saveCalcProfile();calculatePosition();}));
$("calc-stop-distance")?.addEventListener("input",calculatePosition);
$("symbol").addEventListener("change",calculatePosition);
calculatePosition();
document.querySelectorAll("[data-draw-tool]").forEach(b=>b.addEventListener("click",()=>setDrawingTool(b.dataset.drawTool)));
setDrawingTool("pan");
$("drawing-undo")?.addEventListener("click",undoUserDrawing);$("drawing-clear")?.addEventListener("click",clearUserDrawings);loadUserDrawings();

supabase.auth.onAuthStateChange((_event,session)=>{if(session&&!currentSession)showWorkspace(session);else if(!session&&currentSession){currentSession=null;activeConversationId=null;chatConversations=[];if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;}showAuth();}});
let savedRouterModel=null,modelPickerV3=false;try{savedRouterModel=localStorage.getItem("zentrix_openrouter_model");modelPickerV3=localStorage.getItem("zentrix_model_picker_v3")==="1";}catch(_){}
if(!modelPickerV3){
 if(!Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,savedRouterModel)) savedRouterModel=ZENTRIX_DEFAULT_AI_MODEL;
 try{localStorage.setItem("zentrix_openrouter_model",savedRouterModel);localStorage.setItem("zentrix_model_picker_v3","1");}catch(_){}
}
const aiChoice=$("ai-choice");
if(aiChoice){
 const initialModel=Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,savedRouterModel)?savedRouterModel:ZENTRIX_DEFAULT_AI_MODEL;
 const initialChoice="openrouter|"+initialModel;
 if([...aiChoice.options].some(o=>o.value===initialChoice))aiChoice.value=initialChoice;
 aiChoice.addEventListener("change",()=>{
  const choice=selectedAIChoice();
  try{localStorage.setItem("zentrix_openrouter_model",choice.model);}catch(_){}
  syncAIProviderUI();setAnalysisStage(selectedAIModelName()+" selected",false);
 });
}
syncAIProviderUI();

const {data:{session}}=await supabase.auth.getSession();if(session)showWorkspace(session);else showAuth();

// Suggested prompts are shortcuts into the same verified analysis workflow.
document.querySelectorAll("[data-prompt]").forEach(button=>button.addEventListener("click",()=>{ $("prompt").value=button.dataset.prompt.replaceAll("{symbol}",selectedSymbol()); $("chat-form").requestSubmit(); }));

// Voice input is browser-native; provider credentials remain on the server.
const setMicLabel=(text)=>{const span=$("mic")?.querySelector("span");if(span)span.textContent=text;};
$("mic")?.addEventListener("click",()=>{
  const SpeechRecognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SpeechRecognition){addMessage("assistant","VOICE","Voice input is not supported in this browser. You can still type your question.");return;}
  if(activeRecognition){activeRecognition.stop();return;}
  const recognition=new SpeechRecognition();activeRecognition=recognition;recognition.lang="en-IN";recognition.interimResults=false;recognition.maxAlternatives=1;
  $("mic").classList.add("listening");setMicLabel("Listening…");setAnalysisStage("Listening for your question…",true);
  recognition.onresult=event=>{
    const transcript=String(event.results?.[0]?.[0]?.transcript||"").trim();
    if(busy){addMessage("assistant","VOICE","The analyst is already working. Please send your voice question again when it is ready.");return;}
    if(!transcript){addMessage("assistant","VOICE","I did not catch that. Please try again.");return;}
    $("prompt").value=transcript;voiceReplyPending=true;$("chat-form").requestSubmit();
  };
  recognition.onerror=()=>{voiceReplyPending=false;addMessage("assistant","VOICE","I couldn't hear that. Check microphone permission and try again.");};
  recognition.onend=()=>{activeRecognition=null;$("mic").classList.remove("listening");setMicLabel("Voice");if(!busy)setAnalysisStage("Ready for the next request",false);};
  try{recognition.start();}catch(_){activeRecognition=null;$("mic").classList.remove("listening");setMicLabel("Voice");addMessage("assistant","VOICE","Microphone could not start. Check browser permission.");}
});
$("speak-last")?.addEventListener("click",()=>{
  if(!("speechSynthesis" in window)){addMessage("assistant","VOICE","Speech playback is not supported in this browser.");return;}
  const answers=[...document.querySelectorAll(".chat-message.assistant .message-body")];const answer=answers.at(-1)?.textContent?.trim();
  if(!answer){addMessage("assistant","VOICE","There is no answer to read yet.");return;}
  window.speechSynthesis.cancel();const utterance=new SpeechSynthesisUtterance(answer);utterance.lang="en-IN";window.speechSynthesis.speak(utterance);
});

// =========================================================================
// Signal & Setup Lifecycle Tracker (persisted locally; never places orders)
// =========================================================================
const JOURNAL_KEY="zentrix_analysis_journal_v1";
function readJournal(){try{const rows=JSON.parse(localStorage.getItem(JOURNAL_KEY)||"[]");return Array.isArray(rows)?rows:[];}catch(_){return[];}}
function writeJournal(rows){try{localStorage.setItem(JOURNAL_KEY,JSON.stringify(rows));}catch(_){addMessage("assistant","JOURNAL","Could not save locally. Your browser storage may be full or unavailable.");}}
function journalDecision(item){return String(item?.decision||item?.status||item?.analysis?.decision||"POTENTIAL").toUpperCase();}
function updateMonitorBanner(liveFresh){
 const pill=$("setup-monitor-pill"),note=$("setup-monitor-note");
 if(!pill)return;
 if(liveFresh){
  pill.textContent="MONITOR: LIVE FEED";pill.className="pill good";
  if(note)note.textContent="Active setups for the open symbol are checked against fresh market candles. Manual execution only — no orders are placed.";
 }else{
  pill.textContent="MONITOR: PAUSED (STALE/IDLE)";pill.className="pill warn";
  if(note)note.textContent="Underlying feed is not streaming fresh candles right now. Setups are saved safely but are NOT claimed to be live-monitored.";
 }
}
function evaluateTrackedSetups(symbol,candle,feedFresh){
 updateMonitorBanner(feedFresh);
 const rows=readJournal();if(!rows.length)return;
 let mutated=false;
 const next=rows.map(item=>{
  if(!item?.entry_mid||item.symbol!==symbol)return item;
  const res=evaluateSetupAgainstCandle(item,candle,{feedFresh});
  if(res.changed)mutated=true;
  return res.setup;
 });
 if(mutated){writeJournal(next);renderJournal();}
}
function renderJournal(){
 const all=readJournal(),list=$("journal-list");if(!list)return;
 $("journal-count").textContent=all.length+" SAVED";
 $("journal-save").disabled=!latestAnalysis?.symbol&&!localMtfAnalysis?.symbol;
 const closedSet=new Set(["invalidated","target_reached","stop_loss_reached","expired","completed"]);
 const rows=all.filter(item=>{
  const st=item.status||"potential";
  if(setupFilter==="open")return !closedSet.has(st);
  if(setupFilter==="closed")return closedSet.has(st);
  return true;
 });
 list.innerHTML="";
 if(!rows.length){
  list.innerHTML="<p class='muted-copy'>"+(all.length?"No setups match this filter.":"No saved setups yet. Run an analysis or click ✦ Scan Chart, then save it here.")+"</p>";
  return;
 }
 rows.forEach(item=>{
  const card=document.createElement("article");card.className="journal-item";
  const st=item.status||"potential",meta=SETUP_STATUS_META[st]||{label:journalDecision(item),tone:"muted"};
  const head=document.createElement("div");head.className="journal-item-head";
  const title=document.createElement("strong");
  title.textContent=`${item.symbol||"—"} · ${(item.timeframe||"").toUpperCase()} · ${String(item.direction||journalDecision(item)).toUpperCase()}`;
  const badge=document.createElement("span");badge.className="pill "+meta.tone;badge.textContent=meta.label.toUpperCase();
  head.append(title,badge);
  const metaRow=document.createElement("div");metaRow.className="setup-meta-row";
  const savedTime=document.createElement("small");
  savedTime.textContent=new Date(item.created_at||item.saved_at||Date.now()).toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short"});
  const monBadge=document.createElement("span");
  monBadge.className="mc-badge "+(item.monitoring_state==="live_monitored"?"good":"muted");
  monBadge.textContent=item.monitoring_state==="live_monitored"?"LIVE CHECK":"MANUAL";
  metaRow.append(savedTime,monBadge);
  if(item.grade){const gb=document.createElement("span");gb.className="mc-badge muted";gb.textContent="GRADE "+item.grade+(item.score!=null?" · "+item.score:"");metaRow.append(gb);}
  if(item.risk_reward){const rr=document.createElement("span");rr.className="mc-badge good";rr.textContent="R:R 1:"+item.risk_reward;metaRow.append(rr);}
  card.append(head,metaRow);
  if(Number.isFinite(Number(item.entry_mid))){
   const lv=document.createElement("div");lv.className="setup-levels";
   const tp1=item.targets?.[0]?.price;
   lv.innerHTML=`<span>ENTRY<b>${esc(formatPrice(item.entry_mid))}</b></span><span>SL<b>${esc(formatPrice(item.stop_loss))}</b></span><span>TP1<b>${esc(formatPrice(tp1))}</b></span>`;
   card.append(lv);
  }
  const desc=document.createElement("p");
  desc.textContent=item.summary||"Analysis snapshot saved; reopen the related chat for full reasoning.";
  card.append(desc);
  const actions=document.createElement("div");actions.className="setup-card-actions";
  const plotObj=setupToChartDrawing(item);
  if(plotObj){
   const plotBtn=document.createElement("button");plotBtn.type="button";plotBtn.className="button secondary";plotBtn.textContent="Plot on chart";
   plotBtn.addEventListener("click",()=>{
    plottedSetupDrawings=[plotObj];
    overlaysEnabled=true;
    if($("symbol").value!==item.symbol){$("symbol").value=item.symbol;}
    if(item.timeframe&&activeTf!==item.timeframe){activeTf=item.timeframe;document.querySelectorAll("#timeframes button").forEach(x=>x.classList.toggle("active",x.dataset.tf===activeTf));}
    drawChartOverlays();
    setAnalysisStage("Plotted setup "+item.symbol+" "+item.timeframe+" on chart",false);
   });
   actions.append(plotBtn);
  }
  if(!closedSet.has(st)&&item.entry_mid){
   const confirmBtn=document.createElement("button");confirmBtn.type="button";confirmBtn.className="button secondary";
   confirmBtn.textContent=st==="confirmed"?"Mark active":"Mark confirmed";
   confirmBtn.addEventListener("click",()=>{
    const nextStatus=st==="confirmed"?"active":"confirmed";
    writeJournal(readJournal().map(r=>r.id===item.id?transitionSetup(r,nextStatus,"Updated manually by trader."):r));
    renderJournal();
   });
   const doneBtn=document.createElement("button");doneBtn.type="button";doneBtn.className="button secondary";doneBtn.textContent="Complete";
   doneBtn.addEventListener("click",()=>{
    writeJournal(readJournal().map(r=>r.id===item.id?transitionSetup(r,"completed","Completed manually by trader."):r));
    renderJournal();
   });
   actions.append(confirmBtn,doneBtn);
  }
  const remove=document.createElement("button");remove.type="button";remove.className="button danger journal-remove";remove.textContent="Remove";
  remove.addEventListener("click",()=>{
   plottedSetupDrawings=plottedSetupDrawings.filter(d=>d.id!==`setup-plot-${item.id}`);
   writeJournal(readJournal().filter(row=>row.id!==item.id));renderJournal();drawChartOverlays();
  });
  actions.append(remove);card.append(actions);list.appendChild(card);
 });
}
$("journal-save")?.addEventListener("click",()=>{
 const src=localMtfAnalysis?.symbol===selectedSymbol()?localMtfAnalysis:null;
 const srv=latestAnalysis?.symbol===selectedSymbol()?latestAnalysis:null;
 if(!src&&!srv)return;
 const cand=src?.setup_candidate||null;
 const summary=[...document.querySelectorAll("#chat-log .chat-message.assistant .message-body")].at(-1)?.textContent?.trim().slice(0,500)||src?.market_condition?.label||"Analysis snapshot saved.";
 let rec;
 if(cand){
  rec=createSetupRecord({
   symbol:src.symbol,timeframe:cand.timeframe,direction:cand.direction,
   entryZone:cand.entryZone,stopLoss:cand.stopLoss,targets:cand.targets,
   riskReward:cand.riskReward,status:cand.status,
   confirmationConditions:cand.confirmationConditions,
   invalidationConditions:cand.invalidationConditions,
   summary,grade:src.grade,score:src.score,dataQuality:src.data_quality,
   snapshot:{bias:src.market_bias,condition:src.market_condition?.label,confidence:src.confidence},
  });
 }else{
  rec={
   id:crypto.randomUUID(),saved_at:new Date().toISOString(),created_at:new Date().toISOString(),
   symbol:srv?.symbol||src?.symbol||selectedSymbol(),timeframe:activeTf,
   direction:src?.market_bias||"neutral",status:"completed",monitoring_state:"manual_review",
   decision:srv?.decision||src?.decision||"NO_TRADE",
   grade:srv?.grade||src?.grade||null,score:srv?.score??src?.score??null,
   data_quality:srv?.data_quality||src?.data_quality||null,summary,
  };
 }
 const {list,duplicate}=addSetupDeduplicated(readJournal(),rec);
 if(duplicate){setAnalysisStage("Matching open setup already exists (deduplicated)",false);return;}
 writeJournal(list);renderJournal();
 setAnalysisStage(cand?"Setup saved to lifecycle tracker ("+cand.direction.toUpperCase()+" 1:"+cand.riskReward+")":"Analysis snapshot saved to journal",false);
});
$("journal-clear")?.addEventListener("click",()=>{if(!readJournal().length)return;if(!confirm("Delete all saved setups and journal entries from this device?"))return;plottedSetupDrawings=[];writeJournal([]);renderJournal();drawChartOverlays();});
$("journal-export")?.addEventListener("click",()=>{const rows=readJournal();if(!rows.length){setAnalysisStage("Journal is empty; save an analysis first",false);return;}const fields=["created_at","symbol","timeframe","direction","status","entry_mid","stop_loss","risk_reward","grade","score","summary"];const quote=v=>'"'+String(v??"").replace(/"/g,'""')+'"';const csv=[fields.join(","),...rows.map(row=>fields.map(key=>quote(row[key]??row.saved_at)).join(","))].join("\n");const url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));const link=document.createElement("a");link.href=url;link.download="zentrix-setup-tracker.csv";link.click();URL.revokeObjectURL(url);});
document.querySelectorAll("[data-setup-filter]").forEach(btn=>btn.addEventListener("click",()=>{
 setupFilter=btn.dataset.setupFilter||"all";
 document.querySelectorAll("[data-setup-filter]").forEach(b=>b.classList.toggle("active",b===btn));
 renderJournal();
}));
renderJournal();

// =========================================================================
// v2 Controls: Four-Chart Layout, AI Layer Strip, MTF Matrix, Cursor Pin
// =========================================================================
function initMultiChart(){
 if(multiChart)return multiChart;
 const grid=$("multi-chart-grid");if(!grid)return null;
 multiChart=createMultiChartManager({
  container:grid,
  supabase,
  getSymbolOptions:()=>[...$("symbol").options].map(o=>({value:o.value,label:o.textContent})),
  getInitialSymbol:selectedSymbol,
  getEnabledLayers:()=>enabledLayers,
  onActiveChange:snap=>{
   if(!snap)return;
   updateAIContextPill();
   const saveBtn=$("journal-save");if(saveBtn&&snap.analysis)saveBtn.disabled=false;
  },
  onCursorUpdate:c=>{
   const hud=$("cursor-readout");
   if(c&&hud&&!pinnedCursor){
    hud.textContent=`[Panel ${(multiChart?.getActiveSnapshot()?.panelIndex??0)+1} · ${c.symbol} ${c.timeframe}] Cursor ${formatPrice(c.price)}${c.time?" · "+kolkataDate(c.time,true)+" IST":""}`;
   }
   updateAIContextPill();
  },
  onFocusSingle:({symbol,timeframe})=>{
   switchLayout("single");
   if($("symbol").value!==symbol)$("symbol").value=symbol;
   activeTf=timeframe;
   document.querySelectorAll("#timeframes button").forEach(b=>b.classList.toggle("active",b.dataset.tf===activeTf));
   loadUserDrawings();loadChart();
  },
 });
 return multiChart;
}
function switchLayout(mode){
 const isQuad=mode==="quad";
 $("layout-single")?.classList.toggle("active",!isQuad);
 $("layout-quad")?.classList.toggle("active",isQuad);
 $("mc-controls")?.classList.toggle("hidden",!isQuad);
 $("chart")?.classList.toggle("hidden",isQuad);
 $("multi-chart-grid")?.classList.toggle("hidden",!isQuad);
 if(isQuad){
  const mc=initMultiChart();
  mc?.setSyncSymbol($("mc-sync-symbol")?.checked!==false);
  mc?.setSyncCrosshair($("mc-sync-crosshair")?.checked!==false);
  mc?.show(selectedSymbol());
 }else{
  multiChart?.hide();
  if(chart&&$("chart")?.clientWidth>10){chart.applyOptions({width:$("chart").clientWidth,height:$("chart").clientHeight});drawChartOverlays();}
 }
 updateAIContextPill();
}
$("layout-single")?.addEventListener("click",()=>switchLayout("single"));
$("layout-quad")?.addEventListener("click",()=>switchLayout("quad"));
$("mc-sync-symbol")?.addEventListener("change",e=>multiChart?.setSyncSymbol(e.target.checked));
$("mc-sync-crosshair")?.addEventListener("change",e=>multiChart?.setSyncCrosshair(e.target.checked));

// AI Overlay Layer Controls
$("ai-layers-toggle")?.addEventListener("click",()=>{
 overlaysEnabled=!overlaysEnabled;
 const btn=$("ai-layers-toggle");
 if(btn){btn.textContent=overlaysEnabled?"ON":"OFF";btn.classList.toggle("active",overlaysEnabled);}
 drawChartOverlays();multiChart?.setOverlaysVisible(overlaysEnabled);
});
document.querySelectorAll("[data-ai-layer]").forEach(btn=>btn.addEventListener("click",()=>{
 const key=btn.dataset.aiLayer;if(!key)return;
 if(enabledLayers.has(key))enabledLayers.delete(key);else enabledLayers.add(key);
 btn.classList.toggle("active",enabledLayers.has(key));
 drawChartOverlays();multiChart?.redrawOverlays();
}));
$("ai-scan-chart")?.addEventListener("click",()=>{
 if(multiChart?.isActive()){
  const snap=multiChart.getActiveSnapshot();
  if(snap?.bars?.length>=15){
   const res=analyzeMultiTimeframe(snap.symbol,{[snap.timeframe]:snap.bars},{activeTimeframe:snap.timeframe,skipFreshness:false});
   addMessage("assistant","ZENTRIX · ENGINE",res.narrative);
   overlaysEnabled=true;multiChart.setOverlaysVisible(true);
  }else setAnalysisStage("Active panel needs at least 15 candles to scan",false);
  return;
 }
 if(!runLocalAnalysisForActiveChart(true))setAnalysisStage("Load at least 15 chart candles to run instant scan",false);
});
$("ai-layers-clear")?.addEventListener("click",()=>{
 // Strictly preserves userDrawings!
 aiStructureDrawings=[];aiActionDrawings=[];aiOverlaySelection=[];plottedSetupDrawings=[];overlaysEnabled=false;
 const btn=$("ai-layers-toggle");if(btn){btn.textContent="OFF";btn.classList.remove("active");}
 drawChartOverlays();multiChart?.setOverlaysVisible(false);scheduleChatSave();
 setAnalysisStage("AI overlays & AI setups cleared · your manual drawings are preserved",false);
});

// MTF Matrix quick switcher
$("mtf-matrix")?.addEventListener("click",e=>{
 const btn=e.target.closest("button[data-mtf]");if(!btn)return;
 const tf=btn.dataset.mtf;if(!tf)return;
 const tfBtn=document.querySelector(`#timeframes button[data-tf="${tf}"]`);
 if(tfBtn)tfBtn.click();
});

// Pin / Ask Cursor Intelligence
$("cursor-pin-btn")?.addEventListener("click",()=>{
 const hud=$("cursor-hud"),pinBtn=$("cursor-pin-btn"),askBtn=$("cursor-ask-btn"),readout=$("cursor-readout");
 if(pinnedCursor){
  pinnedCursor=null;
  hud?.classList.remove("is-pinned");
  if(pinBtn)pinBtn.textContent="Pin cursor";
  askBtn?.classList.add("hidden");
  if(readout)readout.textContent="Cursor unpinned. Hover chart for live price & OHLC.";
  updateAIContextPill();
  return;
 }
 const candidate=cursorState||(currentBars.length?{symbol:selectedSymbol(),timeframe:activeTf,price:currentBars.at(-1).close,time:currentBars.at(-1).time,candle:currentBars.at(-1)}:null);
 if(!candidate){setAnalysisStage("Load chart data before pinning a cursor level",false);return;}
 pinnedCursor={...candidate};
 hud?.classList.add("is-pinned");
 if(pinBtn)pinBtn.textContent="Unpin";
 askBtn?.classList.remove("hidden");
 if(readout)readout.textContent=`PINNED · ${candidate.symbol} ${candidate.timeframe.toUpperCase()} · ${formatPrice(candidate.price)}${candidate.time?" · "+kolkataDate(candidate.time,true)+" IST":""}`;
 updateAIContextPill();
});
$("cursor-ask-btn")?.addEventListener("click",()=>{
 if(!pinnedCursor)return;
 $("prompt").value=`What market structure, liquidity, order block, or FVG sits near my pinned cursor level of ${formatPrice(pinnedCursor.price)} on ${pinnedCursor.symbol} ${pinnedCursor.timeframe.toUpperCase()}? Explain if it is a meaningful support, resistance, or trap.`;
 $("chat-form").requestSubmit();
});
updateAIContextPill();
