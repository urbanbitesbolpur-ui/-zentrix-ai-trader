/**
 * Candle-chronological backtest primitive. Closed candles and non-lookahead signals required.
 */
export function runChronologicalBacktest({candles=[],signals=[],feeBps=0,slippageBps=0,collisionPolicy="stop_first"}={}) {
 if(!candles.length)return {status:"insufficient_data",trades:[],metrics:null};
 if(collisionPolicy!=="stop_first")throw new Error("Only conservative stop_first collision policy is supported.");
 const bars=[...candles];
 for(let i=1;i<bars.length;i++)if(!(Number(bars[i].time)>Number(bars[i-1].time)))return {status:"invalid_chronology",trades:[],metrics:null,reason:"Input candles must already be strictly chronological with unique timestamps."};
 const signalMap=new Map(signals.map(s=>[Number(s.time),s])),trades=[];let active=null;
 for(const b of bars){
  const t=Number(b.time),h=Number(b.high),l=Number(b.low),c=Number(b.close);
  if(![t,h,l,c].every(Number.isFinite))continue;
  if(active){
   const stop=active.direction==="long"?l<=active.stopLoss:h>=active.stopLoss;
   const target=active.direction==="long"?h>=active.target:l<=active.target;
   if(stop||target){const exit=stop?active.stopLoss:active.target,gross=(exit-active.entry)*(active.direction==="long"?1:-1)/active.entry,cost=(Math.max(0,feeBps)+Math.max(0,slippageBps))*2/10000;
    trades.push({...active,exitTime:t,exitPrice:exit,outcome:stop?"stop":"target",grossReturnPct:gross*100,netReturnPct:(gross-cost)*100});active=null;}
  }
  if(!active){const s=signalMap.get(t);if(s&&["long","short"].includes(s.direction)&&[s.entry,s.stopLoss,s.target].every(v=>Number.isFinite(Number(v)))){
   const e=Number(s.entry),sl=Number(s.stopLoss),tp=Number(s.target),valid=s.direction==="long"?sl<e&&tp>e:sl>e&&tp<e;
   if(valid)active={direction:s.direction,entry:e,stopLoss:sl,target:tp,signalTime:t};
  }}
 }
 const wins=trades.filter(t=>t.netReturnPct>0),losses=trades.filter(t=>t.netReturnPct<=0),gp=wins.reduce((n,t)=>n+t.netReturnPct,0),gl=Math.abs(losses.reduce((n,t)=>n+t.netReturnPct,0));
 let equity=1,peak=1,dd=0;for(const t of trades){equity*=1+t.netReturnPct/100;peak=Math.max(peak,equity);dd=Math.max(dd,(peak-equity)/peak*100);}
 const avg=trades.length?trades.reduce((n,t)=>n+t.netReturnPct,0)/trades.length:null;
 return {status:"completed",trades,metrics:{tradeCount:trades.length,winRatePct:trades.length?wins.length/trades.length*100:null,profitFactor:gl?gp/gl:gp>0?null:0,expectancyPct:avg,maxDrawdownPct:dd,averageReturnPct:avg,feesAndSlippageBpsPerSide:Math.max(0,feeBps)+Math.max(0,slippageBps),collisionPolicy,unclosedPosition:active?{signalTime:active.signalTime,direction:active.direction}:null,
 limitations:["Signals must be generated without future data; this runner does not audit signal generation.","No walk-forward, Monte Carlo or confidence interval is implied.","Funding, borrow, spread, impact and partial fills are excluded unless modeled in supplied costs."]}};
}


/** Expanding-window walk-forward splits. No shuffling; caller owns model fitting. */
export function splitWalkForwardWindows({candles=[],trainBars=500,testBars=100,stepBars=testBars}={}) {
  if(!Array.isArray(candles)||!Number.isInteger(trainBars)||!Number.isInteger(testBars)||!Number.isInteger(stepBars)||trainBars<1||testBars<1||stepBars<1) return {status:"invalid_parameters",windows:[]};
  for(let i=1;i<candles.length;i++) if(!(Number(candles[i].time)>Number(candles[i-1].time))) return {status:"invalid_chronology",windows:[]};
  const windows=[];
  for(let testStart=trainBars;testStart+testBars<=candles.length;testStart+=stepBars) {
    windows.push({fold:windows.length+1,trainStart:0,trainEnd:testStart,testStart,testEnd:testStart+testBars,trainCandles:candles.slice(0,testStart),testCandles:candles.slice(testStart,testStart+testBars)});
  }
  return {status:windows.length?"ready":"insufficient_history",windows,method:"expanding_train_fixed_test_chronological",limitation:"This creates evaluation windows only; it does not fit or tune a strategy."};
}

/** Deterministic bootstrap of already-realized net trade returns; not a strategy optimizer. */
export function runMonteCarloResampling(tradeReturnsPct=[],{iterations=1000,seed=42}={}) {
  if(!Array.isArray(tradeReturnsPct)||!tradeReturnsPct.length||!Number.isInteger(iterations)||iterations<100) return {status:"insufficient_data",simulations:0,distribution:null};
  const values=tradeReturnsPct.map(Number);
  if(values.some(v=>!Number.isFinite(v))) return {status:"invalid_returns",simulations:0,distribution:null};
  let state=(Number(seed)>>>0)||1;
  const random=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/4294967296;};
  const outcomes=[];
  for(let i=0;i<iterations;i++){
    let equity=1,peak=1,maxDrawdown=0;
    for(let j=0;j<values.length;j++){
      equity*=1+values[Math.floor(random()*values.length)]/100;
      peak=Math.max(peak,equity);maxDrawdown=Math.max(maxDrawdown,(peak-equity)/peak*100);
    }
    outcomes.push({returnPct:(equity-1)*100,maxDrawdownPct:maxDrawdown});
  }
  const percentile=(arr,p)=>{const sorted=[...arr].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.floor((sorted.length-1)*p))];};
  const returns=outcomes.map(x=>x.returnPct),drawdowns=outcomes.map(x=>x.maxDrawdownPct);
  return {status:"completed",simulations:iterations,seed:Number(seed)>>>0,distribution:{returnPct:{p05:percentile(returns,.05),p50:percentile(returns,.5),p95:percentile(returns,.95)},maxDrawdownPct:{p05:percentile(drawdowns,.05),p50:percentile(drawdowns,.5),p95:percentile(drawdowns,.95)}},limitation:"Bootstrap resamples the supplied realized trades with replacement. It assumes the sample is representative and does not model regime change, serial dependence, market impact or future strategy validity."};
}
