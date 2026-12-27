import fs from "node:fs";
const DAYS=Number(process.env.DAYS||30), ASSETS=(process.env.SYMBOLS||"DOGE,PEPE,SHIB,ENA,FIL").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
const FEE=0.0005,SLIP=0.0002,RISK=0.015,RR=1.5,OUT="research/kraken_pa_backtest/results";
fs.mkdirSync(OUT,{recursive:true});
const MAP={BTC:"PF_XBTUSD",DOGE:"PF_DOGEUSD",PEPE:"PF_PEPEUSD",SHIB:"PF_SHIBUSD",ENA:"PF_ENAUSD",FIL:"PF_FILUSD"};
const end=Date.now(),start=end-DAYS*86400000,warm=start-3*86400000;
function norm(c){return {time:Number(c.time??c.t??c.timestamp),open:Number(c.open??c.o),high:Number(c.high??c.h),low:Number(c.low??c.l),close:Number(c.close??c.c),volume:Number(c.volume??c.v??0)}}
async function candles(sym){let rows=[];for(let from=warm;from<end;from+=9*86400000){let to=Math.min(end,from+9*86400000),u=new URL(`https://futures.kraken.com/api/charts/v1/trade/${sym}/15m`);u.searchParams.set("from",String(Math.floor(from/1000)));u.searchParams.set("to",String(Math.floor(to/1000)));let r=await fetch(u);if(!r.ok)throw Error("Kraken "+r.status+" "+sym);let j=await r.json();rows.push(...(j.candles||[]).map(norm));}return rows.sort((a,b)=>a.time-b.time).filter((c,i,a)=>i===0||c.time>a[i-1].time).filter(c=>c.time+900000<=end)}
const instruments=await (await fetch("https://futures.kraken.com/derivatives/api/v3/instruments")).json();
const symbols={};for(const a of ASSETS){let s=MAP[a];if(!instruments.instruments.some(x=>x.symbol===s&&x.tradeable!==false))throw Error("No Kraken tradable future "+s);symbols[a]=await candles(s);console.log("Loaded",a,symbols[a].length,"15m candles");}
const byTime=new Map();for(const a of ASSETS)for(let i=96;i<symbols[a].length-1;i++){let c=symbols[a][i];if(c.time<start)continue;let prev=symbols[a][i-96];let ret=c.close/prev.close-1;let row=byTime.get(c.time)||[];row.push({asset:a,i,ret,c,next:symbols[a][i+1]});byTime.set(c.time,row);}
const positions={},trades=[];
for(const [time,row] of [...byTime.entries()].sort((a,b)=>a[0]-b[0])){
 // manage open trades using this candle, stop wins if both touched
 for(const x of row){let p=positions[x.asset];if(!p)continue;let sl=p.side==="LONG"?x.c.low<=p.stop:x.c.high>=p.stop,tp=p.side==="LONG"?x.c.high>=p.tp:x.c.low<=p.tp,expired=time-p.entryTime>=24*3600000;if(sl||tp||expired){let raw=sl?p.stop:tp?p.tp:x.c.close,exit=raw*(p.side==="LONG"?1-SLIP:1+SLIP),gross=p.side==="LONG"?(exit-p.entry)/p.entry:(p.entry-exit)/p.entry,net=(gross-2*FEE)*100;trades.push({...p,exitTime:new Date(time).toISOString(),exit,result:sl?"SL":tp?"TP":"TIME",netPct:+net.toFixed(4)});delete positions[x.asset];}}
 const eligible=row.filter(x=>!positions[x.asset]).sort((a,b)=>a.ret-b.ret);if(eligible.length<2)continue;
 const loser=eligible[0],gainer=eligible.at(-1);
 for(const x of [loser,gainer]){let side=x===loser?"LONG":"SHORT",entry=x.next.open*(side==="LONG"?1+SLIP:1-SLIP),stop=entry*(side==="LONG"?1-RISK:1+RISK),tp=entry*(side==="LONG"?1+RISK*RR:1-RISK*RR);positions[x.asset]={asset:x.asset,side,rankReturnPct:+(x.ret*100).toFixed(3),signalTime:new Date(time).toISOString(),entryTime:time,entry,stop,tp};}
}
for(const [asset,p] of Object.entries(positions)){let c=symbols[asset].at(-1),exit=c.close*(p.side==="LONG"?1-SLIP:1+SLIP),gross=p.side==="LONG"?(exit-p.entry)/p.entry:(p.entry-exit)/p.entry;trades.push({...p,exitTime:new Date(c.time).toISOString(),exit,result:"EOD",netPct:+((gross-2*FEE)*100).toFixed(4)});}
function summarize(a){let t=trades.filter(x=>x.asset===a),wins=t.filter(x=>x.netPct>0),gp=wins.reduce((s,x)=>s+x.netPct,0),gl=Math.abs(t.filter(x=>x.netPct<=0).reduce((s,x)=>s+x.netPct,0));let eq=1,peak=1,dd=0;for(let x of t){eq*=1+x.netPct/100;peak=Math.max(peak,eq);dd=Math.min(dd,(eq/peak-1)*100)}return {asset:a,trades:t.length,winRatePct:+(t.length?wins.length/t.length*100:0).toFixed(2),profitFactor:gl?+(gp/gl).toFixed(3):0,netReturnPct:+((eq-1)*100).toFixed(2),maxDrawdownPct:+dd.toFixed(2),longs:t.filter(x=>x.side==="LONG").length,shorts:t.filter(x=>x.side==="SHORT").length}}
const summary=ASSETS.map(summarize),total=summary.reduce((s,x)=>s+x.trades,0);console.log("REVERSAL_SUMMARY",JSON.stringify(summary));console.log("TOTAL",total);
fs.writeFileSync(OUT+"/reversal_summary.csv",["asset,trades,winRatePct,profitFactor,netReturnPct,maxDrawdownPct,longs,shorts",...summary.map(x=>Object.values(x).join(","))].join("\n"));
fs.writeFileSync(OUT+"/reversal_trades.csv",trades.length?Object.keys(trades[0]).join(",")+"\n"+trades.map(x=>Object.values(x).join(",")).join("\n"):"asset,trades");
fs.writeFileSync(OUT+"/reversal_info.json",JSON.stringify({days:DAYS,startUtc:new Date(start).toISOString(),endUtc:new Date(end).toISOString(),universe:ASSETS,rule:"among universe assets, 24h (96x15m candles) worst performer long, best performer short; enter next 15m open; 1.5% stop, 1.5R take profit, 24h time exit; stop-first if both hit",feesPerSide:FEE,slippagePerSide:SLIP,funding:"excluded",summary},null,2));
