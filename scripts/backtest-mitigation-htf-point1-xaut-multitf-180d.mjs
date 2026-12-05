import fs from "node:fs/promises";
import path from "node:path";

const INPUT="artifacts/market-data";
const DAYS=180,TF=Number(process.env.EXECUTION_MINUTES||240),HTF=TF*4,PIVOT=2,EMA_PERIOD=50,RR=2;
const OUT=`artifacts/mitigation-htf-point1-${TF}m`;
const FEE=Number(process.env.FEE_PER_SIDE||0.0005),SLIPPAGE=Number(process.env.SLIPPAGE_PER_SIDE||0.0002);
let SYMBOLS=(process.env.LBANK_SYMBOLS||"").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
function parseCsv(s){const lines=s.trim().split(/\r?\n/),h=lines.shift().split(",");return lines.map(line=>{const a=line.split(","),o={};h.forEach((k,i)=>o[k]=a[i]);return {timestamp:Number(o.timestamp),open:Number(o.open),high:Number(o.high),low:Number(o.low),close:Number(o.close),volume:Number(o.volume||0)};}).filter(x=>[x.timestamp,x.open,x.high,x.low,x.close].every(Number.isFinite));}
function resample(rows,mins){const span=mins*60000,m=new Map();for(const c of rows){const t=Math.floor(c.timestamp/span)*span;let x=m.get(t);if(!x)m.set(t,x={timestamp:t,open:c.open,high:c.high,low:c.low,close:c.close,volume:0,count:0});x.high=Math.max(x.high,c.high);x.low=Math.min(x.low,c.low);x.close=c.close;x.volume+=c.volume;x.count++;}return [...m.values()].sort((a,b)=>a.timestamp-b.timestamp).filter(x=>x.count===mins/5);}
function ema(v,n){const k=2/(n+1),out=Array(v.length).fill(null);let e=null;for(let i=0;i<v.length;i++){e=e===null?v[i]:v[i]*k+e*(1-k);if(i>=n-1)out[i]=e;}return out;}
function pivots(c){const hi=[],lo=[];for(let i=PIVOT;i<c.length-PIVOT;i++){let H=true,L=true;for(let j=i-PIVOT;j<=i+PIVOT;j++){if(j===i)continue;if(c[j].high>=c[i].high)H=false;if(c[j].low<=c[i].low)L=false;}if(H)hi.push({i,p:c[i].high});if(L)lo.push({i,p:c[i].low});}return {hi,lo};}
function htfTrend(c,h){const e=ema(h.map(x=>x.close),EMA_PERIOD),dirs=h.map((x,i)=>e[i]===null?0:(x.close>e[i]?1:x.close<e[i]?-1:0));let j=-1;return c.map(x=>{while(j+1<h.length&&h[j+1].timestamp+HTF*60000<=x.timestamp)j++;return j>=0?dirs[j]:0;});}
function run(symbol,raw,start,end){
 const c=resample(raw,TF),h=resample(raw,HTF),trend=htfTrend(c,h),{hi,lo}=pivots(c);
 const merged=[...hi.map(x=>({...x,type:"H"})),...lo.map(x=>({...x,type:"L"}))].sort((a,b)=>a.i-b.i);
 const diag={candles4h:c.length,candles16h:h.length,bullTrendBars:trend.filter(x=>x===1).length,bearTrendBars:trend.filter(x=>x===-1).length,patterns:0,trendQualified:0,breaks:0,retests:0,entriesBeforeWindow:0,entriesInWindow:0,invalidRisk:0};
 const events=[];
 for(let k=0;k+2<merged.length;k++){
  const a=merged[k],b=merged[k+1],d=merged[k+2],known=d.i+PIVOT;if(known>=c.length)continue;
  if(a.type==="H"&&b.type==="L"&&d.type==="H"&&d.p<a.p){diag.patterns++;if(trend[a.i]===-1){diag.trendQualified++;events.push({side:"SHORT",p1:a,p2:d,level:b.p,known});}}
  if(a.type==="L"&&b.type==="H"&&d.type==="L"&&d.p>a.p){diag.patterns++;if(trend[a.i]===1){diag.trendQualified++;events.push({side:"LONG",p1:a,p2:d,level:b.p,known});}}
 }
 const trades=[];
 for(const ev of events){
  let broken=-1;for(let i=ev.known;i<c.length;i++){if(ev.side==="SHORT"?c[i].close<ev.level:c[i].close>ev.level){broken=i;break;}}
  if(broken<0)continue;diag.breaks++;
  let confirm=-1;for(let i=broken+1;i<c.length-1;i++){const x=c[i],touch=x.high>=ev.level&&x.low<=ev.level,dir=ev.side==="SHORT"?(x.close<x.open&&x.close<ev.level):(x.close>x.open&&x.close>ev.level);if(touch&&dir){confirm=i;break;}}
  if(confirm<0)continue;diag.retests++;
  const ei=confirm+1,entryTime=c[ei].timestamp;if(entryTime<start){diag.entriesBeforeWindow++;continue;}if(entryTime>=end)continue;diag.entriesInWindow++;
  const entry=c[ei].open,stop=ev.p1.p,risk=ev.side==="SHORT"?stop-entry:entry-stop;if(!(risk>0)){diag.invalidRisk++;continue;}
  const target=ev.side==="SHORT"?entry-RR*risk:entry+RR*risk;let exit=null,exitIndex=null,reason="OPEN";
  for(let j=ei;j<c.length;j++){const z=c[j],sl=ev.side==="SHORT"?z.high>=stop:z.low<=stop,tp=ev.side==="SHORT"?z.low<=target:z.high>=target;if(sl&&tp){exit=stop;exitIndex=j;reason="STOP_AND_TARGET_SAME_BAR_STOP_FIRST";break;}if(sl){exit=stop;exitIndex=j;reason="STOP";break;}if(tp){exit=target;exitIndex=j;reason="TP_2R";break;}}
  const mark=exit===null?c.at(-1).close:exit,gross=ev.side==="SHORT"?(entry-mark)/risk:(mark-entry)/risk,cost=(entry+mark)*(FEE+SLIPPAGE)/risk;
  trades.push({symbol,side:ev.side,patternTime:new Date(c[ev.p1.i].timestamp).toISOString(),breakTime:new Date(c[broken].timestamp).toISOString(),confirmationTime:new Date(c[confirm].timestamp).toISOString(),entryTime:new Date(entryTime).toISOString(),exitTime:exitIndex===null?"":new Date(c[exitIndex].timestamp).toISOString(),entry,stopPoint1:stop,target2R:target,exit:exit??"",exitReason:reason,grossR:+gross.toFixed(4),costR:+cost.toFixed(4),netR:+(gross-cost).toFixed(4)});
 }
 return {trades,diag};
}
function summary(rows){const closed=rows.filter(x=>x.exitReason!=="OPEN"),open=rows.filter(x=>x.exitReason==="OPEN"),wins=closed.filter(x=>x.netR>0),loss=closed.filter(x=>x.netR<=0),gp=wins.reduce((s,x)=>s+x.netR,0),gl=-loss.reduce((s,x)=>s+x.netR,0);return {signals:rows.length,closed:closed.length,open:open.length,wins:wins.length,losses:loss.length,winRatePct:closed.length?+(100*wins.length/closed.length).toFixed(2):null,realizedNetR:+closed.reduce((s,x)=>s+x.netR,0).toFixed(2),openUnrealizedNetR:+open.reduce((s,x)=>s+x.netR,0).toFixed(2),profitFactor:gl?+(gp/gl).toFixed(3):null};}
function drawdownR(rows){const closed=rows.filter(x=>x.exitReason!=="OPEN"&&x.exitTime).sort((a,b)=>Date.parse(a.exitTime)-Date.parse(b.exitTime));let equity=0,peak=0,maxDD=0;for(const t of closed){equity+=t.netR;peak=Math.max(peak,equity);maxDD=Math.max(maxDD,peak-equity);}return +maxDD.toFixed(2);}
function directionSummary(rows){return Object.fromEntries(["LONG","SHORT"].map(side=>{const subset=rows.filter(x=>x.side===side);return [side,{...summary(subset),maxDrawdownR:drawdownR(subset)}];}));}
await fs.mkdir(OUT,{recursive:true});
const manifest=JSON.parse(await fs.readFile(path.join(INPUT,"manifest.json"),"utf8"));
if(!SYMBOLS.length)SYMBOLS=manifest.requestedSymbols||manifest.symbols||((manifest.results||[]).filter(x=>!x.error).map(x=>x.symbol));
if(!SYMBOLS.length)throw new Error("No symbols found in market-data manifest; refusing to publish an empty backtest.");
console.log("BACKTEST_UNIVERSE "+JSON.stringify(SYMBOLS));
const end=Number(process.env.BACKTEST_END||Math.floor(Date.now()/300000)*300000),start=end-DAYS*86400000,all=[],perSymbol=[],failures=[];
for(const symbol of SYMBOLS){try{const raw=parseCsv(await fs.readFile(path.join(INPUT,symbol.toLowerCase()+"-5m.csv"),"utf8"));const r=run(symbol,raw,start,end);all.push(...r.trades);perSymbol.push({symbol,...summary(r.trades),diagnostics:r.diag});console.log(symbol+" "+JSON.stringify(perSymbol.at(-1)));}catch(e){failures.push({symbol,error:e.message});console.error("FAILED "+symbol+" "+e.message);}}
const btc=all.filter(x=>x.symbol==="BTCUSDT"),alts=all.filter(x=>x.symbol!=="BTCUSDT");
const report={source:"LBank linear futures Mark Price 5m candles",universeSelection:manifest.universeSelection||"explicit",selectionTimestamp:manifest.selectionTimestamp||null,window:{start:new Date(start).toISOString(),end:new Date(end).toISOString(),days:DAYS},universe:SYMBOLS,assumptions:{executionTimeframe:`${TF}m`,trendTimeframe:`${HTF}m`,trendFilter:`${HTF}m HTF EMA50, only fully closed HTF candles`,pattern:"confirmed alternating H-L-lower-H short / L-H-higher-L long",trendCheck:"HTF direction at first swing",break:"4h candle close beyond point 3",retest:"touch point 3 then directional candle close beyond it",entry:"next 4h candle open",stop:"behind point 1",target:"2R",sameBar:"stop first",feePerSide:FEE,slippagePerSide:SLIPPAGE,windowBy:"entry timestamp",overlap:"signals can overlap; no portfolio cap"},btcSummary:summary(btc),altcoinSummary:summary(alts),allSummary:summary(all),directionSummary:directionSummary(all),allClosedTradeSequenceMaxDrawdownR:drawdownR(all),perSymbol,failures,trades:all};
const csv=rows=>{if(!rows.length)return "";const cols=Object.keys(rows[0]);return [cols.join(","),...rows.map(r=>cols.map(k=>JSON.stringify(r[k]??"")).join(","))].join("\n")+"\n";};
await fs.writeFile(path.join(OUT,"trades.csv"),csv(all));await fs.writeFile(path.join(OUT,"per-symbol-summary.csv"),csv(perSymbol.map(x=>({...x,diagnostics:JSON.stringify(x.diagnostics)}))));await fs.writeFile(path.join(OUT,"report.json"),JSON.stringify(report,null,2));
const md=["# LBank 180-Day Mitigation HTF / Point-1 Backtest","",`Execution timeframe: ${TF}m | HTF trend timeframe: ${HTF}m`, `Window: ${report.window.start} — ${report.window.end}`,"","## Aggregate results","","| Market | Signals | Closed | Open | Wins | Losses | Win rate | Realized Net R | Open R | PF |","|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"];
for(const [n,s] of [["BTC",report.btcSummary],["Altcoins",report.altcoinSummary],["All crypto",report.allSummary]])md.push(`| ${n} | ${s.signals} | ${s.closed} | ${s.open} | ${s.wins} | ${s.losses} | ${s.winRatePct??"n/a"}% | ${s.realizedNetR} | ${s.openUnrealizedNetR} | ${s.profitFactor??"n/a"} |`);
md.push("","## Per-symbol","","| Symbol | Signals | Closed | Open | Win rate | Net R | PF |","|---|---:|---:|---:|---:|---:|---:|");
for(const x of perSymbol)md.push(`| ${x.symbol} | ${x.signals} | ${x.closed} | ${x.open} | ${x.winRatePct??"n/a"}% | ${x.realizedNetR} | ${x.profitFactor??"n/a"} |`);
md.push("","## Long / Short and drawdown","","| Side | Signals | Closed | Wins | Losses | Win rate | Net R | PF | Max drawdown (R) |","|---|---:|---:|---:|---:|---:|---:|---:|---:|");
for(const side of ["LONG","SHORT"]){const s=report.directionSummary[side];md.push(`| ${side} | ${s.signals} | ${s.closed} | ${s.wins} | ${s.losses} | ${s.winRatePct??"n/a"}% | ${s.realizedNetR} | ${s.profitFactor??"n/a"} | ${s.maxDrawdownR} |`);}
md.push(``,`All closed trades sequence max drawdown: ${report.allClosedTradeSequenceMaxDrawdownR}R. Drawdown is calculated from cumulative realized R ordered by exit timestamp; overlapping positions are not marked-to-market, so this is a trade-sequence statistic, not portfolio equity drawdown.`,``,`## Methodology`,``,`5m LBank linear futures Mark Price candles resampled to the configured execution timeframe and 4x higher-timeframe trend candles. HTF EMA50 is used only after the HTF candle closes. Pattern uses confirmed 2-left/2-right pivots. Entry is next execution-timeframe open after a retest-touch and directional confirmation candle. Stop behind point 1, target 2R. If stop and target touch in the same candle, stop is assumed first. Fee 0.05% and slippage 0.02% per side. Only entries opened during the last 180 days count. Signals may overlap; no portfolio position cap. Open positions are marked at last close and separated from realized results.","","## Diagnostics","","Per-symbol diagnostics are in per-symbol-summary.csv and report.json.","","## Data failures","");
for(const f of failures)md.push(`- ${f.symbol}: ${f.error}`);
await fs.writeFile(path.join(OUT,"report.md"),md.join("\n")+"\n");
console.log("FINAL_RESULT "+JSON.stringify({window:report.window,btcSummary:report.btcSummary,altcoinSummary:report.altcoinSummary,allSummary:report.allSummary,directionSummary:report.directionSummary,allClosedTradeSequenceMaxDrawdownR:report.allClosedTradeSequenceMaxDrawdownR,perSymbol,failures},null,2));
