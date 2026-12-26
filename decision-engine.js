/**
 * Adversarial decision gate. Evidence classification only; never submits orders.
 */
export function evaluateDecision({opportunityAssessment,frames={},activeTimeframe="15m",setupCandidate=null,options={}}={}) {
 const hypotheses=opportunityAssessment?.hypotheses;
 if(!hypotheses) return {state:"INSUFFICIENT_MARKET_DATA",direction:"none",reasons:["Opportunity assessment missing."],challenges:[],tradeAllowed:false,probability:null};
 const fresh=Object.values(frames).filter(f=>f?.status==="ok"&&!f.isStale);
 if(!fresh.length) return {state:"INSUFFICIENT_MARKET_DATA",direction:"none",reasons:["No fresh timeframe data."],challenges:["Stale data cannot support a trade decision."],tradeAllowed:false,probability:null};
 const long=hypotheses.long, short=hypotheses.short;
 const side=long.score>=short.score?"long":"short", chosen=side==="long"?long:short, other=side==="long"?short:long;
 const opposite=side==="long"?"sell":"buy";
 const primary=frames["1h"]?.status==="ok"&&!frames["1h"].isStale?frames["1h"]:frames["4h"];
 const challenges=[],warnings=[];
 if(other.score>=chosen.score-8) challenges.push("Opposite hypothesis is close in evidence score.");
 if(chosen.opposingTimeframes?.length) challenges.push("Opposing structure: "+chosen.opposingTimeframes.join(", ")+".");
 if(primary?.direction===opposite) challenges.push("Primary 1H/4H structure opposes the leading hypothesis.");
 if(!chosen.triggerReady) challenges.push("No confirmed BOS/CHoCH trigger supports entry timing.");
 const active=frames[activeTimeframe]||fresh[0], atr=Number(active?.indicators?.volatility?.atr14??active?.indicators?.volatility?.atr);
 const entry=Number(setupCandidate?.entryMid??setupCandidate?.entry), price=Number(active?.currentPrice);
 if(setupCandidate&&Number.isFinite(atr)&&atr>0&&Number.isFinite(entry)&&Number.isFinite(price)&&Math.abs(price-entry)/atr>(options.maxEntryDistanceAtr??1.25)) challenges.push("Proposed entry is late relative to current price.");
 if(setupCandidate&&!setupCandidate.invalidationConditions?.length) challenges.push("Setup has no explicit invalidation condition.");
 const primaryMissing=!(frames["1h"]?.status==="ok"&&!frames["1h"].isStale)&&!(frames["4h"]?.status==="ok"&&!frames["4h"].isStale);
 const candidate=chosen.status==="candidate_for_decision_review"&&chosen.score>=(options.minimumEvidenceScore??60);
 let state="NO_VALID_SETUP",direction="none";
 if(challenges.length) state="WAIT_FOR_CONFIRMATION";
 else if(candidate&&!primaryMissing&&chosen.triggerReady){state=side==="long"?"LONG_OPPORTUNITY":"SHORT_OPPORTUNITY";direction=side;}
 else if(chosen.score>=35||chosen.triggerReady) state="WAIT_FOR_CONFIRMATION";
 if(primaryMissing) warnings.push("Higher-timeframe confirmation incomplete.");
 if(!setupCandidate) warnings.push("No executable setup candidate supplied; classification only.");
 return {state,direction,leadingHypothesis:side,evidenceScore:chosen.score,opposingEvidenceScore:other.score,
  reasons:chosen.evidenceGroups.filter(g=>g.points>0).map(g=>g.group+": "+g.evidence.join("; ")),
  challenges,warnings,tradeAllowed:false,probability:null,probabilityStatus:"uncalibrated_unavailable",
  adversarialReview:{oppositeScore:other.score,opposingTimeframes:chosen.opposingTimeframes??[],challengeCount:challenges.length},
  limitations:["Decision labels are not profitability guarantees.","A validated trade plan and separate risk check are required before execution."]};
}
