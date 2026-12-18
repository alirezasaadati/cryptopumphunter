import fs from "node:fs/promises";
import path from "node:path";
import { isCryptoPerpetualSymbol } from "../src/lbank-futures-market-data.js";
import { analyzeSmartMoneyLong, classifySmartMoneyTrend } from "../src/smart-money-long.js";

const BASE="https://openapi.lbank.com";
const DAYS=30;
const WARMUP_DAYS=55;
const INTERVALS={"15m":900000,"4h":14400000,"1d":86400000};
const LIMIT=1000;
const FEE_PER_SIDE=Number(process.env.FEE_PER_SIDE ?? 0.0005);
const SLIPPAGE_PER_SIDE=Number(process.env.SLIPPAGE_PER_SIDE ?? 0.0002);
const OUT="artifacts/smart-money-long-backtest";
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function post(endpoint,body) {
  const response=await fetch(BASE+endpoint,{
    method:"POST",
    headers:{"content-type":"application/json",accept:"application/json","ex-timestamp":(BigInt(Date.now())*1000000n).toString()},
    body:JSON.stringify({category:"linear",...body})
  });
  const raw=await response.text();
  if(!response.ok) throw new Error(`LBank HTTP ${response.status}: ${raw.slice(0,200)}`);
  const payload=JSON.parse(raw);
  if(Number(payload?.code)!==200) throw new Error(`LBank API ${payload?.code}: ${payload?.message||"unknown"}`);
  return payload;
}

async function fetchCandles(symbol,interval,startTime,endTime) {
  const step=INTERVALS[interval], byTime=new Map();
  let cursor=endTime, previousOldest=Infinity, requests=0;
  while(cursor>startTime && requests<20) {
    const payload=await post("/api/v3/market/kline",{symbol,interval,startTime:cursor,limit:LIMIT,type:"mark"});
    const rows=payload?.data?.list;
    if(!Array.isArray(rows)||!rows.length) break;
    for(const row of rows) {
      const c={time:Number(row.timestamp),open:Number(row.open),high:Number(row.high),low:Number(row.low),close:Number(row.close),volume:Number(row.qty??row.amount??0)};
      if(Object.values(c).every(Number.isFinite)&&c.time>=startTime&&c.time+step<=endTime&&c.open>0&&c.low>0&&c.high>=Math.max(c.open,c.close)&&c.low<=Math.min(c.open,c.close)&&c.volume>=0)
        byTime.set(c.time,c);
    }
    const oldest=Math.min(...rows.map(x=>Number(x.timestamp)).filter(Number.isFinite));
    if(!Number.isFinite(oldest)||oldest>=previousOldest) break;
    previousOldest=oldest; cursor=oldest-1; requests++;
    if(rows.length<LIMIT) break;
    await sleep(130);
  }
  return [...byTime.values()].sort((a,b)=>a.time-b.time);
}

function tradeSummary(trades) {
  const closed=trades.filter(t=>t.exitReason!=="OPEN"), wins=closed.filter(t=>t.netR>0), losses=closed.filter(t=>t.netR<=0);
  let equity=0,peak=0,maxDrawdown=0;
  for(const t of closed){equity+=t.netR;peak=Math.max(peak,equity);maxDrawdown=Math.max(maxDrawdown,peak-equity);}
  const grossProfit=wins.reduce((s,t)=>s+t.netR,0),grossLoss=-losses.reduce((s,t)=>s+t.netR,0);
  return {signals:trades.length,closed:closed.length,open:trades.length-closed.length,wins:wins.length,losses:losses.length,
    winRatePct:closed.length?+(wins.length*100/closed.length).toFixed(2):null,
    netR:+closed.reduce((s,t)=>s+t.netR,0).toFixed(3),
    profitFactor:grossLoss?+(grossProfit/grossLoss).toFixed(3):null,
    maxDrawdownR:+maxDrawdown.toFixed(3)};
}

function runSymbol(symbol,data,windowStart,windowEnd) {
  const {m15,h4,d1,btc4h}=data, trades=[], diagnostics={barsChecked:0,signals:0,blockedByBtc:0,skippedOpen:0, rejectionReasons:{}};
  let nextAllowedTime=0;
  for(let i=0;i<m15.length-1;i++) {
    const bar=m15[i], closedAt=bar.time+INTERVALS["15m"];
    if(closedAt<windowStart||closedAt>=windowEnd||closedAt<nextAllowedTime) continue;
    const closed4h=h4.filter(c=>c.time+INTERVALS["4h"]<=closedAt);
    const closed1d=d1.filter(c=>c.time+INTERVALS["1d"]<=closedAt);
    const closedBtc=btc4h.filter(c=>c.time+INTERVALS["4h"]<=closedAt);
    if(closed4h.length<30||closed1d.length<20||closedBtc.length<30) continue;
    diagnostics.barsChecked++;
    const btcTrend=classifySmartMoneyTrend(closedBtc);
    if(btcTrend==="BEARISH") diagnostics.blockedByBtc++;
    const result=analyzeSmartMoneyLong({symbol,fourHour:closed4h,daily:closed1d,fifteenMin:m15.slice(Math.max(0,i-159),i+1),bitcoinTrend:btcTrend});
    if(!result.signal) { const reason=result.diagnostics?.[0]||"unknown"; diagnostics.rejectionReasons[reason]=(diagnostics.rejectionReasons[reason]||0)+1; continue; }
    const next=m15[i+1], entry=next.open, stop=result.signal.stop, risk=entry-stop, riskPct=risk/entry;
    if(!(risk>0)||riskPct<0.0015||riskPct>0.06){diagnostics.skippedOpen++;continue;}
    const target=entry+2*risk;
    let exit=null,exitTime=null,exitReason="OPEN";
    for(let j=i+1;j<m15.length;j++){
      const c=m15[j],stopHit=c.low<=stop,targetHit=c.high>=target;
      if(stopHit&&targetHit){exit=stop;exitTime=c.time;exitReason="STOP_AND_TARGET_SAME_BAR_STOP_FIRST";break;}
      if(stopHit){exit=stop;exitTime=c.time;exitReason="STOP";break;}
      if(targetHit){exit=target;exitTime=c.time;exitReason="TP_2R";break;}
      if(c.time+INTERVALS["15m"]>=windowEnd) break;
    }
    if(exit===null) {exit=m15.at(-1).close;exitTime=m15.at(-1).time;exitReason="OPEN";}
    const grossR=(exit-entry)/risk;
    const costR=((entry+exit)*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE))/risk;
    trades.push({symbol,side:"LONG",score:result.score,signalTime:new Date(closedAt).toISOString(),
      entryTime:new Date(next.time).toISOString(),entry,stop,target2R:target,exit,exitTime:new Date(exitTime).toISOString(),
      exitReason,grossR:+grossR.toFixed(4),costR:+costR.toFixed(4),netR:+(grossR-costR).toFixed(4),
      setup:result.signal.context});
    diagnostics.signals++;
    nextAllowedTime=exitReason==="OPEN"?windowEnd:exitTime+INTERVALS["15m"];
  }
  return {trades,diagnostics};
}

const now=Date.now(),endTime=Math.floor(now/INTERVALS["15m"])*INTERVALS["15m"]-1;
const windowStart=endTime-DAYS*86400000,historyStart=endTime-WARMUP_DAYS*86400000;
console.log("Loading all eligible crypto perpetuals from LBank...");
const [tickerPayload,symbolPayload]=await Promise.all([
  post("/api/v3/market/tickers-full",{}),
  post("/api/v3/market/symbols",{})
]);
const tickers=tickerPayload?.data?.list, contracts=symbolPayload?.data?.list;
if(!Array.isArray(tickers)||!Array.isArray(contracts)) throw new Error("LBank returned an invalid futures universe.");
const active=new Set(contracts.filter(x=>String(x?.category||"linear").toLowerCase()==="linear"&&Number(x?.state)===1&&String(x?.status||"online").toLowerCase()==="online").map(x=>String(x?.symbol||"").toUpperCase()));
// Backtest all currently listed crypto perpetuals; deliberately no turnover/liquidity cutoff.
const symbols=[...new Set(tickers.map(x=>String(x?.s??x?.symbol??"").toUpperCase()).filter(s=>active.has(s)&&isCryptoPerpetualSymbol(s)))].sort();
if(!symbols.length) throw new Error("No eligible active crypto USDT perpetual symbols.");
const all=[...new Set([...symbols,"BTCUSDT"])];
const results=[],skipped=[];
for(const symbol of all) {
  console.log(`Downloading ${symbol} candles...`);
  try {
    const [m15,h4,d1]=await Promise.all([
      fetchCandles(symbol,"15m",historyStart,endTime),
      fetchCandles(symbol,"4h",historyStart,endTime),
      fetchCandles(symbol,"1d",historyStart,endTime)
    ]);
    if(m15.length<80||h4.length<30||d1.length<20) {
      skipped.push({symbol,reason:"insufficient_history",counts:{m15:m15.length,h4:h4.length,d1:d1.length}});
      continue;
    }
    await fs.mkdir(path.join(OUT,"data"),{recursive:true});
    await fs.writeFile(path.join(OUT,"data",`${symbol}.json`),JSON.stringify({m15,h4,d1})+"\n");
    results.push({symbol,m15,h4,d1});
  } catch(error) {
    skipped.push({symbol,reason:String(error?.message||error)});
  }
}
const btc=results.find(x=>x.symbol==="BTCUSDT");
if(!btc) throw new Error("BTCUSDT history is required for market-risk filtering.");
const reports=[],allTrades=[];
const testedSymbols=results.filter(x=>x.symbol!=="BTCUSDT").map(x=>x.symbol);
for(const symbol of testedSymbols) {
  const d=results.find(x=>x.symbol===symbol);
  const result=runSymbol(symbol,{...d,btc4h:btc.h4},windowStart,endTime);
  const row={symbol,...tradeSummary(result.trades),diagnostics:result.diagnostics};
  reports.push(row);allTrades.push(...result.trades);
}
const report={
  strategy:"Smart Money Long experimental",
  source:"LBank linear perpetual Mark Price candles",
  universe:{selection:"All active eligible crypto USDT perpetuals; no 24h turnover/liquidity filter",symbols:results.filter(x=>x.symbol!=="BTCUSDT").map(x=>x.symbol),skipped},
  window:{start:new Date(windowStart).toISOString(),end:new Date(endTime).toISOString(),days:DAYS},
  assumptions:{execution:"next 15m candle open after fully closed retest candle",stop:"below liquidity-sweep low plus 0.2 ATR buffer",
    target:"2R full exit",sameBar:"stop first",btcFilter:"block if confirmed BTC 4H structure is bearish",
    feesPerSide:FEE_PER_SIDE,slippagePerSide:SLIPPAGE_PER_SIDE,
    derivatives:"Historical open-interest series is not available from the public LBank endpoints used; OI confirmation excluded from scoring. Funding history is also excluded from scoring until aligned historical OI is available.",
    overlap:"one open trade per symbol; next setup only after prior trade closes",
    note:"Only closed candles are used. Higher-timeframe candles are included only after their close. This is a historical simulation, not an execution guarantee."},
  aggregate:tradeSummary(allTrades.sort((a,b)=>a.exitTime.localeCompare(b.exitTime))),perSymbol:reports,skipped,trades:allTrades
};
await fs.mkdir(OUT,{recursive:true});
await fs.writeFile(path.join(OUT,"report.json"),JSON.stringify(report,null,2)+"\n");
await fs.writeFile(path.join(OUT,"report.md"),[
 "# Smart Money Long — 30-day backtest","",
 `Window: ${report.window.start} → ${report.window.end}`,"",
 `Symbols tested: ${reports.length} | ${reports.map(r=>r.symbol).join(", ")}`,"",
 `Signals: ${report.aggregate.signals} | Closed: ${report.aggregate.closed} | Win rate: ${report.aggregate.winRatePct??"n/a"}% | Net R: ${report.aggregate.netR} | PF: ${report.aggregate.profitFactor??"n/a"} | Max DD: ${report.aggregate.maxDrawdownR}R`,"",
 "| Symbol | Trades | Win rate | Net R | PF | Max DD R |","|---|---:|---:|---:|---:|---:|",
 ...reports.map(r=>`| ${r.symbol} | ${r.closed} | ${r.winRatePct??"n/a"}% | ${r.netR} | ${r.profitFactor??"n/a"} | ${r.maxDrawdownR} |`),"",
 "## Limitations","",
 report.assumptions.derivatives,"",
 report.assumptions.note
].join("\n")+"\n");
console.log(JSON.stringify({aggregate:report.aggregate,perSymbol:reports,reportPath:path.join(OUT,"report.json")},null,2));
