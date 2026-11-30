import { mkdir, writeFile } from "node:fs/promises";
import { runXautOrderBlockBacktest } from "./xaut-orderblock-engine.mjs";
import { analyzeXautEnsemble } from "./xaut-multi-agent.mjs";

const BASE = "https://futures.kraken.com";
const SYMBOL = "PF_XAUTUSD";
const H1 = 3_600_000, M15 = 900_000, H4 = 14_400_000, DAY = 86_400_000;
const DAYS = Math.max(30, Math.min(365, Number(process.env.XAUT_DAYS || 180)));
const WARMUP_DAYS = 60;
const FEE = Number(process.env.XAUT_FEE || 0.0005);
const SLIP = Number(process.env.XAUT_SLIPPAGE || 0.0002);
const SIDE_FILTER = "SHORT";

async function getJson(url) {
  const r = await fetch(url, {headers:{accept:"application/json"},signal:AbortSignal.timeout(30000)});
  const body = await r.text();
  if (!r.ok) throw new Error("Kraken HTTP "+r.status+": "+body.slice(0,300));
  const j = JSON.parse(body);
  if (j.result === "error" || j.error) throw new Error("Kraken API error: "+JSON.stringify(j.error||j.errors));
  return j;
}
async function verifyContract() {
  const j=await getJson(BASE+"/derivatives/api/v3/instruments");
  const items=j.instruments||j.result?.instruments||[];
  const x=items.find(v=>String(v.symbol).toUpperCase()===SYMBOL);
  if(!x) throw new Error("Kraken Futures instruments endpoint did not return "+SYMBOL);
  if(x.tradeable===false) throw new Error(SYMBOL+" is not tradeable according to Kraken.");
  return x;
}
async function fetchCandles(resolution, interval, fromMs, toMs) {
  const rows=[], chunk=interval*1400;
  for(let from=fromMs;from<toMs;from+=chunk){
    const to=Math.min(toMs,from+chunk),u=new URL(BASE+"/api/charts/v1/trade/"+SYMBOL+"/"+resolution);
    u.searchParams.set("from",String(Math.floor(from/1000)));
    u.searchParams.set("to",String(Math.floor(to/1000)));
    u.searchParams.set("count","1500");
    const j=await getJson(u); rows.push(...(j.candles||[]));
  }
  const map=new Map();
  for(const v of rows){
    const c={time:Number(v.time),open:Number(v.open),high:Number(v.high),low:Number(v.low),close:Number(v.close),volume:Number(v.volume)};
    if(Object.values(c).every(Number.isFinite)&&c.time+interval<=Date.now()) map.set(c.time,c);
  }
  return [...map.values()].sort((a,b)=>a.time-b.time);
}
function stats(trades){
  const wins=trades.filter(t=>t.netR>0), losses=trades.filter(t=>t.netR<0);
  const gw=wins.reduce((s,t)=>s+t.netR,0), gl=Math.abs(losses.reduce((s,t)=>s+t.netR,0));
  let eq=0,peak=0,dd=0;
  for(const t of trades){eq+=t.netR;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq);}
  return {trades:trades.length,wins:wins.length,losses:losses.length,winRatePct:trades.length?100*wins.length/trades.length:0,
    netR:trades.reduce((s,t)=>s+t.netR,0),expectancyR:trades.length?trades.reduce((s,t)=>s+t.netR,0)/trades.length:0,
    profitFactor:gl?gw/gl:gw?null:0,maxDrawdownR:dd};
}
function tradeEnsemble(h1,m15,h4,from,to){
  const trades=[], decisions=[], counts={LONG:0,SHORT:0,NO_TRADE:0};
  let h1i=0,h4i=0,activeUntil=-1;
  for(let i=80;i<m15.length-2;i++){
    const bar=m15[i], closeTime=bar.time+M15;
    if(closeTime<from||closeTime>=to) continue;
    while(h1i+1<h1.length&&h1[h1i+1].time+H1<=closeTime)h1i++;
    while(h4i+1<h4.length&&h4[h4i+1].time+H4<=closeTime)h4i++;
    if(closeTime<=activeUntil)continue;
    const hh=h1.slice(Math.max(0,h1i-299),h1i+1), mm=m15.slice(Math.max(0,i-119),i+1), hhh=h4.slice(Math.max(0,h4i-249),h4i+1);
    if(hh.length<60||mm.length<60||hhh.length<55)continue;
    const decision=analyzeXautEnsemble({h1:hh,m15:mm,h4:hhh});
    decisions.push(decision); counts[decision.decision]++;
    if(decision.decision==="NO_TRADE"||decision.decision!==SIDE_FILTER)continue;
    const dir=decision.decision==="LONG"?1:-1;
    const prior=mm.slice(-9,-1), atrNow=mm.slice(-15).reduce((s,c)=>s+c.high-c.low,0)/15;
    const swing=dir===1?Math.min(...prior.map(c=>c.low)):Math.max(...prior.map(c=>c.high));
    const stop=dir===1?swing-0.2*atrNow:swing+0.2*atrNow;
    const entryBar=m15[i+1], entry=entryBar.open*(1+dir*SLIP);
    const risk=dir===1?entry-stop:stop-entry, riskPct=risk/entry;
    if(!(risk>0)||riskPct<0.0025||riskPct>0.015)continue;
    const t={side:decision.decision,decisionScore:decision.decisionScore,consensus:decision.consensus,
      signalTime:closeTime,entryTime:entryBar.time,entry,stop,risk,riskPct,target1:entry+dir*1.5*risk,target2:entry+dir*2.5*risk,
      exitTime:null,exitPrice:null,exitReason:null,target1Hit:false,target2Hit:false,netR:0};
    let remaining=1, tp1Time=null;
    const end=Math.min(m15.length-1,i+1+96);
    for(let k=i+1;k<=end;k++){
      const b=m15[k], gap=dir===1?b.open<=stop:b.open>=stop, hitStop=dir===1?b.low<=stop:b.high>=stop;
      if(gap||hitStop){
        const raw=gap?b.open:stop, fill=raw*(1-dir*SLIP);
        t.netR+=remaining*(dir*(fill-entry)/risk-FEE*(entry+fill)/risk);
        t.exitTime=b.time;t.exitPrice=fill;t.exitReason="STOP";remaining=0;break;
      }
      if(!t.target1Hit&&(dir===1?b.high>=t.target1:b.low<=t.target1)){
        const fill=t.target1*(1-dir*SLIP);
        t.netR+=0.5*(dir*(fill-entry)/risk-FEE*(entry+fill)/risk);
        remaining=0.5;t.target1Hit=true;tp1Time=b.time;
      }
      if(t.target1Hit&&!t.target2Hit&&b.time>tp1Time&&(dir===1?b.high>=t.target2:b.low<=t.target2)){
        const fill=t.target2*(1-dir*SLIP);
        t.netR+=remaining*(dir*(fill-entry)/risk-FEE*(entry+fill)/risk);
        remaining=0;t.target2Hit=true;t.exitTime=b.time;t.exitPrice=fill;t.exitReason="TARGET_2";break;
      }
      if(k===end){
        const fill=b.close*(1-dir*SLIP);
        t.netR+=remaining*(dir*(fill-entry)/risk-FEE*(entry+fill)/risk);
        remaining=0;t.exitTime=b.time;t.exitPrice=fill;t.exitReason="TIME_EXIT";
      }
    }
    if(remaining>0){
      const b=m15[end],fill=b.close*(1-dir*SLIP);
      t.netR+=remaining*(dir*(fill-entry)/risk-FEE*(entry+fill)/risk);
      t.exitTime=b.time;t.exitPrice=fill;t.exitReason="TIME_EXIT";
    }
    trades.push(t);activeUntil=t.exitTime;
    i=Math.max(i,Math.floor((t.exitTime-m15[0].time)/M15));
  }
  return {trades,decisions,counts};
}
const now=Date.now(), cutoff=now-DAYS*DAY, fetchFrom=cutoff-WARMUP_DAYS*DAY;
console.log("Verifying Kraken Futures contract "+SYMBOL);
const contract=await verifyContract();
console.log("Contract verified; downloading 1h, 15m and 4h candles.");
const [h1,m15,h4]=await Promise.all([
  fetchCandles("1h",H1,fetchFrom,now),
  fetchCandles("15m",M15,fetchFrom,now),
  fetchCandles("4h",H4,fetchFrom,now)
]);
if(h1.length<200||m15.length<500||h4.length<80)throw new Error("Insufficient candles: "+JSON.stringify({h1:h1.length,m15:m15.length,h4:h4.length}));
console.log("Candles received: "+JSON.stringify({h1:h1.length,m15:m15.length,h4:h4.length}));
const baseline=runXautOrderBlockBacktest(h1,m15,{feePerSide:FEE,slippagePerSide:SLIP});
const baseTrades=baseline.trades.filter(t=>t.entryTime>=cutoff&&t.entryTime<now&&String(t.side).toUpperCase()==="SHORT");
const ensemble=tradeEnsemble(h1,m15,h4,cutoff,now);
const split=cutoff+Math.floor(DAYS*2/3)*DAY;
const holdout=tradeEnsemble(h1,m15,h4,split,now);
const summarizeShort=trades=>stats(trades.filter(t=>t.side==="SHORT"));
const report={
  symbol:SYMBOL,tradeSideFilter:SIDE_FILTER,contract:{symbol:contract.symbol,tradeable:contract.tradeable,type:contract.type,underlying:contract.underlying},
  period:{from:new Date(cutoff).toISOString(),to:new Date(now).toISOString()},
  candles:{h1:h1.length,m15:m15.length,h4:h4.length},
  methodology:{ensemble:"4 directional analysts + independent risk veto; 3-of-4 consensus, score >=72; 15m close decision, next 15m open entry",
    stop:"prior 8 closed 15m candles swing extreme +/- 0.2 average 15m range; risk 0.25%-1.5%",
    targets:"50% at 1.5R; remaining 50% at 2.5R; 96-bar time exit; stop-first same-candle handling",
    costs:{feePerSide:FEE,slippagePerSide:SLIP},fundingModeled:false,liveTrading:false},
  baseline:{short:summarizeShort(baseTrades),trades:baseTrades},
  ensemble:{short:summarizeShort(ensemble.trades),decisionCounts:ensemble.counts,decisionsEvaluated:ensemble.decisions.length,trades:ensemble.trades},
  holdout:{from:new Date(split).toISOString(),to:new Date(now).toISOString(),short:summarizeShort(holdout.trades),decisionCounts:holdout.counts,trades:holdout.trades},
  analystDiagnostics:{},
};
for(const d of ensemble.decisions)for(const a of d.analysts){
  const x=report.analystDiagnostics[a.name]??={calls:0,directions:{LONG:0,SHORT:0,FLAT:0},confidenceSum:0,vetoes:0};
  x.calls++;x.directions[a.direction]=(x.directions[a.direction]||0)+1;x.confidenceSum+=a.confidence;if(a.veto)x.vetoes++;
}
for(const x of Object.values(report.analystDiagnostics))x.averageConfidence=x.calls?x.confidenceSum/x.calls:0;
await mkdir("artifacts",{recursive:true});
await writeFile("artifacts/xaut-five-analyst-short-report.json",JSON.stringify(report,null,2));
const fmt=x=>x==null?"∞":Number(x).toFixed(3);
const md=[
"# XAUT Futures — five-analyst SHORT-only backtest","",
"Contract: "+SYMBOL+" (Kraken Futures)",
"Period: "+report.period.from+" to "+report.period.to,
"Candles: "+JSON.stringify(report.candles),"",
"| System | Short trades | Win rate | Net R | Expectancy R | PF | Max DD R |",
"|---|---:|---:|---:|---:|---:|---:|",
...["baseline","ensemble","holdout"].map(k=>{const x=report[k].short;return "| "+k+" | "+x.trades+" | "+x.winRatePct.toFixed(2)+"% | "+x.netR.toFixed(3)+" | "+x.expectancyR.toFixed(3)+" | "+fmt(x.profitFactor)+" | "+x.maxDrawdownR.toFixed(3)+" |";}),
"","## Ensemble decision counts",
JSON.stringify(ensemble.counts),"",
"## Analyst activity",
"| Analyst | Evaluations | LONG | SHORT | FLAT | Avg confidence | Vetoes |",
"|---|---:|---:|---:|---:|---:|---:|",
...Object.entries(report.analystDiagnostics).map(([n,x])=>"| "+n+" | "+x.calls+" | "+x.directions.LONG+" | "+x.directions.SHORT+" | "+x.directions.FLAT+" | "+x.averageConfidence.toFixed(1)+" | "+x.vetoes+" |"),
"","Costs include configured fees and slippage. Funding is not modeled. Historical results are not a guarantee; no live orders are placed.",""
].join("\n");
await writeFile("artifacts/xaut-five-analyst-short-report.md",md);
console.log(md);
