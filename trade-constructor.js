/**
 * Structural plan builder. Requires explicit invalidation and opposing market levels.
 */
export function constructStructuralTradePlan({direction,entry,structuralInvalidation,opposingLevels=[],costs={},minimumNetRR=1.2,maximumRiskPct=2}={}) {
 const side=direction==="long"||direction==="short"?direction:null,e=Number(entry),sl=Number(structuralInvalidation);
 if(!side||!Number.isFinite(e)||e<=0||!Number.isFinite(sl)||sl<=0)return {valid:false,status:"insufficient_inputs",reason:"Direction, positive entry and structural invalidation are required."};
 const risk=side==="long"?e-sl:sl-e;
 if(risk<=0)return {valid:false,status:"invalid_structure",reason:"Stop must be beyond invalidation on the loss side."};
 const riskPct=risk/e*100;
 if(riskPct>maximumRiskPct)return {valid:false,status:"risk_limit_exceeded",riskPct,reason:"Structural stop exceeds configured maximum risk."};
 const levels=(Array.isArray(opposingLevels)?opposingLevels:[]).map(x=>({price:Number(x.price),source:x.source??"unspecified",label:x.label??"opposing structure"}))
  .filter(x=>Number.isFinite(x.price)&&x.price>0&&(side==="long"?x.price>e:x.price<e))
  .sort((a,b)=>side==="long"?a.price-b.price:b.price-a.price);
 const feeBps=Math.max(0,Number(costs.feeBps)||0),slippageBps=Math.max(0,Number(costs.slippageBps)||0);
 const roundTripCost=e*(feeBps+slippageBps)*2/10000,targets=[];
 for(const level of levels){
  if(targets.some(t=>Math.abs(t.price-level.price)<=Math.max(e*0.0001,1e-10)))continue;
  const reward=Math.abs(level.price-e),grossRR=reward/risk,netRR=Math.max(0,(reward-roundTripCost)/(risk+roundTripCost));
  if(netRR<minimumNetRR)continue;
  targets.push({...level,grossRR:Number(grossRR.toFixed(2)),netRR:Number(netRR.toFixed(2)),takeProfit:"TP"+(targets.length+1)});
  if(targets.length===3)break;
 }
 if(!targets.length)return {valid:false,status:"no_justified_target",reason:"No supplied opposing level meets minimum net R:R; no target invented.",entry:e,stopLoss:sl,risk,riskPct,roundTripCost};
 return {valid:true,status:"structural_plan",direction:side,entry:e,stopLoss:sl,risk,riskPct,targets,
  costs:{feeBps,slippageBps,roundTripCost,assumption:"User/config-supplied estimates only; not broker verified."},
  targetSource:"explicit_opposing_market_levels",probability:null,warning:"Research plan only; not an order."};
}
