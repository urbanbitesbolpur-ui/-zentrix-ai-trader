/**
 * ZENTRIX Phase 3: independent directional opportunity assessment.
 * Scores represent evidence quality, never win probabilities.
 */
const TIMEFRAME_ORDER = ["1d", "4h", "1h", "30m", "15m", "5m", "1m"];
const TIMEFRAME_WEIGHTS = { "1d": 0.14, "4h": 0.18, "1h": 0.24, "30m": 0.08, "15m": 0.14, "5m": 0.12, "1m": 0.10 };
const ok=f=>f&&f.status==="ok"&&!f.isStale;
const sideOf=f=>f?.direction==="buy"?"long":f?.direction==="sell"?"short":"none";
const clamp=n=>Math.max(0,Math.min(100,n));
function classifyRegime(frames,active){
 const order=[active,"1h","4h","15m","30m","5m","1d","1m"].filter(Boolean);
 const f=order.map(t=>frames[t]).find(ok);
 if(!f)return {regime:"insufficient_data",sourceTimeframe:null,strategySuitability:[]};
 const c=f.marketCondition?.condition??"transitional";
 const regime=c==="trending_bullish"||c==="trending_bearish"?"trending":c==="range_bound"?"range":c==="consolidating"?"volatility_compression":"transitional";
 return {regime,sourceTimeframe:f.timeframe,condition:c,adx:f.indicators?.volatility?.adx14??null,atrRatio:f.indicators?.volatility?.atr_ratio??null,
 strategySuitability:[
 {strategy:"trend_pullback",fit:regime==="trending"?"preferred_candidate":"low_fit"},
 {strategy:"range_reversion",fit:regime==="range"?"preferred_candidate":"low_fit"},
 {strategy:"volatility_breakout",fit:regime==="volatility_compression"?"watch_for_expansion":"unconfirmed"},
 {strategy:"liquidity_reversal",fit:f.latestSweep?"context_available_confirmation_required":"unconfirmed"}
 ],limitation:"Descriptive regime classification, not a forecast."};
}
function evaluate(frames,side){
 const opp=side==="long"?"short":"long",dir=side==="long"?"buy":"sell";
 const fs=TIMEFRAME_ORDER.map(t=>frames[t]).filter(ok);
 if(!fs.length)return {side,status:"insufficient_data",score:0,scoreMeaning:"evidence_quality_not_probability",evidenceGroups:[],conflicts:["No fresh timeframe data."],missingData:TIMEFRAME_ORDER};
 const weights={structure:25,higherTimeframe:15,trigger:20,liquidity:12,location:10,zone:10,participation:8};
 const groups=[],conflicts=[];
 const add=(group,framesHit,evidence)=>groups.push({group,points:framesHit.length?weights[group]:0,maxPoints:weights[group],sourceTimeframes:framesHit.map(f=>f.timeframe),evidence:framesHit.length?evidence(framesHit):["No supporting evidence."]});
 const aligned=fs.filter(f=>sideOf(f)===side),opposed=fs.filter(f=>sideOf(f)===opp);
 const htf=aligned.filter(f=>["1d","4h"].includes(f.timeframe));
 const trigger=fs.filter(f=>side==="long"?(f.bullishMss||f.bullishBos):(f.bearishMss||f.bearishBos));
 const sweep=fs.filter(f=>side==="long"?f.sweepLow:f.sweepHigh);
 const location=fs.filter(f=>side==="long"?f.premiumDiscount==="discount":f.premiumDiscount==="premium");
 const zone=fs.filter(f=>[...(f.fvgs||[]),...(f.orderBlocks||[])].some(z=>z.direction===dir&&!["mitigated","invalidated"].includes(z.status)));
 const participation=fs.filter(f=>f.knowledge?.volumeAuction?.available&&f.knowledge.volumeAuction.classification===(side==="long"?"high_participation_bullish_close":"high_participation_bearish_close"));
 const topWeight=Math.max(0,...aligned.map(f=>TIMEFRAME_WEIGHTS[f.timeframe]??.05));
 add("structure",aligned,x=>x.map(f=>f.timeframe+": "+side+" structure"));
 groups[0].points=aligned.length?Math.round(weights.structure*Math.min(1,topWeight/.24)):0;
 add("higherTimeframe",htf,x=>x.map(f=>f.timeframe+": aligned HTF context"));
 add("trigger",trigger,x=>x.map(f=>f.timeframe+": confirmed BOS/CHoCH"));
 add("liquidity",sweep,x=>x.map(f=>f.timeframe+": liquidity sweep"));
 add("location",location,x=>x.map(f=>f.timeframe+": favorable premium/discount"));
 add("zone",zone,x=>x.map(f=>x.timeframe+": matching active FVG/order block"));
 add("participation",participation,x=>x.map(f=>f.timeframe+": reported volume with directional close"));
 if(opposed.length)conflicts.push("Opposing structure on: "+opposed.map(f=>f.timeframe).join(", ")+".");
 const primary=fs.find(f=>f.timeframe==="1h")||fs.find(f=>f.timeframe==="4h")||fs[0];
 if(primary&&sideOf(primary)===opp)conflicts.push("Primary context ("+primary.timeframe+") opposes "+side+".");
 if(!trigger.length)conflicts.push("No confirmed directional structure-break trigger.");
 if(!htf.length)conflicts.push("No aligned fresh 1D/4H confirmation.");
 const raw=groups.reduce((n,g)=>n+g.points,0),penalty=opposed.length?Math.min(20,opposed.length*6):0,score=Math.round(clamp(raw-penalty));
 const status=score>=60&&trigger.length&&!(primary&&sideOf(primary)===opp)?"candidate_for_decision_review":score>=35?"watch_context_only":"insufficient_confluence";
 return {side,status,score,rawEvidenceScore:raw,conflictPenalty:penalty,scoreMeaning:"evidence_quality_not_probability",evidenceGroups:groups,conflicts,triggerReady:Boolean(trigger.length),missingData:TIMEFRAME_ORDER.filter(t=>!ok(frames[t])),supportingTimeframes:[...new Set(groups.flatMap(g=>g.sourceTimeframes))],opposingTimeframes:opposed.map(f=>f.timeframe),limitation:"Evidence groups cap correlated observations. Uncalibrated score is not a win probability or expectancy."};
}
export function buildOpportunityAssessment(frames={},activeTimeframe="15m"){
 const regime=classifyRegime(frames,activeTimeframe),long=evaluate(frames,"long"),short=evaluate(frames,"short"),gap=long.score-short.score;
 return {version:"0.1.0",validationStatus:"initial_hypothesis_unvalidated",regime,hypotheses:{long,short},comparison:gap>=12?"long_evidence_leads":gap<=-12?"short_evidence_leads":"balanced_or_unclear",relativeEvidenceGap:Math.abs(gap),decision:"NOT_MADE_IN_PHASE_3",nextStage:"decision_engine",warnings:["LONG and SHORT are evaluated independently; scores are not probabilities.","No entry, stop, target or order is created.","A higher score does not establish a valid trade."]};
}
