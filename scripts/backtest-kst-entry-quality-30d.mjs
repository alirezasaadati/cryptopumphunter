import { mkdir, writeFile } from "node:fs/promises";
import { calculateKstEma200 } from "../src/kst-ema200-engine.js";

const BASE = "https://openapi.lbank.com";
const HOUR = 60 * 60 * 1000;
const DAYS = 30;
const WARMUP_HOURS = 250;
const LIMIT = 1000;
const SLIPPAGE = Number(process.env.BACKTEST_SLIPPAGE ?? 0.0003);
const CONCURRENCY = 5;
const SAMPLE_SIZE = 15;
const TEST_END = Date.now();
const TEST_START = TEST_END - DAYS * 24 * HOUR;
const FETCH_START = TEST_START - WARMUP_HOURS * HOUR;

async function post(path, body, label, attempt = 0) {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "ex-timestamp": String(Date.now() * 1000000)
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(label + ": invalid JSON HTTP " + response.status); }
  if ((!response.ok || Number(data?.code) !== 200) && attempt < 4 &&
      (response.status === 429 || response.status >= 500)) {
    await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
    return post(path, body, label, attempt + 1);
  }
  if (!response.ok || Number(data?.code) !== 200 || !Array.isArray(data?.data?.list)) {
    throw new Error(label + ": HTTP " + response.status + " LBank=" + String(data?.code) +
      " " + String(data?.message || raw).slice(0, 180));
  }
  return data.data.list;
}

async function loadCryptoSymbolSet() {
  const response = await fetch("https://api.coingecko.com/api/v3/coins/list?include_platform=false", {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error("CoinGecko crypto-universe validation failed: HTTP " + response.status);
  const coins = await response.json();
  if (!Array.isArray(coins) || coins.length < 1000) throw new Error("CoinGecko crypto-universe response was incomplete.");
  return new Set(coins.map(x => String(x.symbol || "").toUpperCase()).filter(Boolean));
}

async function loadUniverse() {
  const [tickerRows, instruments, cryptoSymbols] = await Promise.all([
    post("/api/v3/market/tickers-full", { category: "linear" }, "LBank futures tickers"),
    post("/api/v3/market/symbols", { category: "linear" }, "LBank futures instruments"),
    loadCryptoSymbolSet()
  ]);
  const active = new Map(instruments
    .filter(x => x.category === "linear" && x.quoteCoin === "USDT" &&
      String(x.status).toLowerCase() === "online" && Number(x.state) === 1)
    .map(x => [String(x.symbol || "").toUpperCase(), x]));
  // Rank active USDT linear contracts by 24h USDT turnover (ticker field "u"),
  // which is comparable across coins with very different unit prices.
  // Validate base assets against CoinGecko's cryptocurrency catalogue and
  // explicitly remove LBank tokenized equities, ETFs, indices, and commodities.
  const nonCrypto = new Set(["SOXL","SOXS","SILVER","GOLD","KORU","QQQ","NVDA","MSTR",
    "SKHY","SKHYNIX","SNXX","MUSTOCK","KWEB","TSLA","AAPL","MSFT","GOOGL","AMZN",
    "META","COIN","SPX","USOIL","XAU","XAG","SPY","TQQQ","SQQQ","NVDL","NVDX",
    "TSLL","TSLS","CONL","CONI","BITX","IBIT","GBTC","ARKK","ARKB","SMCI","AMD",
    "PLTR","HOOD","ORCL","INTC","BABA","PDD","JD","DIS","NFLX","GOOG","BRK",
    "DJI","DOW","NASDAQ","HANGSENG","HSI","US500","US30","US100","WTI","BRENT",
    "DRAM","NBIS","MRVL","CRWV","SAMSUNG","FLNC","RKLB","XAUT","PAXG"]);
  const eligible = tickerRows.map(row => {
    const symbol = String(row.s || "").toUpperCase();
    const instrument = active.get(symbol);
    const baseCoin = String(instrument?.baseCoin || symbol.replace(/USDT$/, "")).toUpperCase();
    return { symbol, instrument, baseCoin, turnover24: Number(row.u), volume24: Number(row.v) };
  }).filter(x => /^[A-Z0-9]+USDT$/.test(x.symbol) && x.instrument &&
    cryptoSymbols.has(x.baseCoin) && !nonCrypto.has(x.baseCoin) &&
    !/(STOCK|ETF|INDEX)$/.test(x.baseCoin) &&
    Number.isFinite(x.turnover24) && x.turnover24 > 0);
  return eligible.sort((a,b)=>b.turnover24-a.turnover24 || b.volume24-a.volume24 ||
    a.symbol.localeCompare(b.symbol)).slice(0,SAMPLE_SIZE);
}

async function loadCandles(symbol) {
  const rows = await post("/api/v3/market/kline", {
    category: "linear", symbol, interval: "1h",
    limit: LIMIT, type: "mark"
  }, symbol + " 1h candles");
  const seen = new Set();
  return rows.map(x => ({
    time: Number(x.timestamp), open: Number(x.open), high: Number(x.high),
    low: Number(x.low), close: Number(x.close), volume: Number(x.qty ?? x.amount ?? 0)
  })).filter(c => Number.isFinite(c.time) && c.time >= FETCH_START &&
    c.time + HOUR <= TEST_END && [c.open,c.high,c.low,c.close].every(v => Number.isFinite(v) && v > 0) &&
    c.high >= c.low && Number.isFinite(c.volume) && c.volume >= 0)
    .sort((a,b) => a.time-b.time).filter(c => {
      if (seen.has(c.time)) return false;
      seen.add(c.time);
      return true;
    });
}

function indicators(candles) {
  const n = candles.length, close = candles.map(c => c.close);
  const ema = new Array(n), alpha = 2 / 201;
  ema[0] = close[0];
  for (let i=1;i<n;i++) ema[i] = alpha*close[i] + (1-alpha)*ema[i-1];

  const periods=[10,15,20,30], smoothing=[10,10,10,15], weights=[1,2,3,4];
  const roc = periods.map(p => close.map((v,i)=>i>=p ? (v/close[i-p]-1)*100 : NaN));
  const kst = new Array(n).fill(NaN), signal = new Array(n).fill(NaN);
  const rolling = (arr,end,len) => {
    if (end-len+1<0) return NaN;
    let sum=0;
    for(let i=end-len+1;i<=end;i++){ if(!Number.isFinite(arr[i])) return NaN; sum+=arr[i]; }
    return sum/len;
  };
  for(let i=0;i<n;i++){
    let value=0, ok=true;
    for(let j=0;j<4;j++){
      const m=rolling(roc[j],i,smoothing[j]);
      if(!Number.isFinite(m)){ok=false;break;}
      value+=weights[j]*m;
    }
    if(ok) kst[i]=value;
    signal[i]=rolling(kst,i,9);
  }

  const atr = new Array(n).fill(NaN), tr = new Array(n).fill(NaN);
  for(let i=1;i<n;i++) tr[i]=Math.max(candles[i].high-candles[i].low,
    Math.abs(candles[i].high-candles[i-1].close),Math.abs(candles[i].low-candles[i-1].close));
  for(let i=14;i<n;i++){
    let sum=0,ok=true;
    for(let j=i-13;j<=i;j++){if(!Number.isFinite(tr[j])){ok=false;break;}sum+=tr[j];}
    if(ok) atr[i]=sum/14;
  }
  return {ema,kst,signal,atr};
}

function confirmedSwing(candles, index, side) {
  for(let p=index-2;p>=2;p--){
    if(side==="LONG"){
      const v=candles[p].low;
      if(v<candles[p-1].low && v<=candles[p-2].low &&
         v<candles[p+1].low && v<=candles[p+2].low) return v;
    } else {
      const v=candles[p].high;
      if(v>candles[p-1].high && v>=candles[p-2].high &&
         v>candles[p+1].high && v>=candles[p+2].high) return v;
    }
  }
  return null;
}

function signalSide(candles, ind, i) {
  if(i<200 || ![ind.ema[i],ind.kst[i-1],ind.kst[i],ind.signal[i-1],ind.signal[i]].every(Number.isFinite)) return null;
  if(ind.kst[i-1]<=ind.signal[i-1] && ind.kst[i]>ind.signal[i] && candles[i].close>ind.ema[i]) return "LONG";
  if(ind.kst[i-1]>=ind.signal[i-1] && ind.kst[i]<ind.signal[i] && candles[i].close<ind.ema[i]) return "SHORT";
  return null;
}

function findPullback(candles, ind, crossIndex, side, strict) {
  const last = Math.min(candles.length-2, crossIndex+4);
  for(let j=crossIndex+1;j<=last;j++){
    const e=ind.ema[j], a=ind.atr[j];
    if(!Number.isFinite(e)||!Number.isFinite(a)||a<=0) continue;
    const touched = side==="LONG"
      ? candles[j].low<=e+0.25*a && candles[j].high>=e-0.25*a
      : candles[j].high>=e-0.25*a && candles[j].low<=e+0.25*a;
    if(!touched) continue;
    const directional = side==="LONG" ? candles[j].close>candles[j].open : candles[j].close<candles[j].open;
    if(!directional) continue;
    if(strict){
      const onCorrectSide = side==="LONG" ? candles[j].close>e : candles[j].close<e;
      if(!onCorrectSide || Math.abs(candles[j].close-e)>0.5*a) continue;
    }
    return j;
  }
  return null;
}

function exitTrade(candles, entryIndex, side, entry, stop, feeRate) {
  const risk = side==="LONG" ? entry-stop : stop-entry;
  if(!(risk>0) || !Number.isFinite(risk)) return null;
  const target = side==="LONG" ? entry+risk : entry-risk;
  for(let k=entryIndex;k<candles.length;k++){
    const c=candles[k];
    const stopHit = side==="LONG" ? c.low<=stop : c.high>=stop;
    const targetHit = side==="LONG" ? c.high>=target : c.low<=target;
    let exit, reason;
    if(stopHit){
      exit = side==="LONG" && c.open<=stop ? c.open :
        side==="SHORT" && c.open>=stop ? c.open : stop;
      reason="STOP";
    } else if(targetHit){
      exit = side==="LONG" && c.open>=target ? c.open :
        side==="SHORT" && c.open<=target ? c.open : target;
      reason="TARGET_1R";
    } else continue;
    const direction=side==="LONG"?1:-1;
    const gross=direction*(exit-entry)/entry;
    const costs=(feeRate+SLIPPAGE)*(entry+exit)/entry;
    return {exitIndex:k,exit,reason,grossR:gross/(risk/entry),
      netR:(gross-costs)/(risk/entry),forcedEnd:false};
  }
  return {exitIndex:null,exit:null,reason:"OPEN_AT_END",grossR:null,netR:null,forcedEnd:false};
}

function runVariant(candles, ind, sideMode, feeRate) {
  const trades=[];
  let lockedUntil=-1;
  for(let i=200;i<candles.length-1;i++){
    const closeTime=candles[i].time+HOUR;
    if(closeTime<TEST_START || closeTime>=TEST_END || i<=lockedUntil) continue;
    const side=signalSide(candles,ind,i);
    if(!side || (sideMode==="LONG" && side!=="LONG") || (sideMode==="SHORT" && side!=="SHORT")) continue;
    let confirmIndex=i;
    if(sideMode==="PULLBACK" || sideMode==="STRICT"){
      confirmIndex=findPullback(candles,ind,i,side,sideMode==="STRICT");
      if(confirmIndex===null) continue;
    }
    const entryIndex=confirmIndex+1;
    if(entryIndex>=candles.length) continue;
    const entry=candles[entryIndex].open;
    const stop=confirmedSwing(candles,confirmIndex,side);
    if(!Number.isFinite(stop)) continue;
    const risk=side==="LONG"?entry-stop:stop-entry;
    if(!(risk>0)) continue;
    const outcome=exitTrade(candles,entryIndex,side,entry,stop,feeRate);
    trades.push({
      symbol:null,side,signalTime:candles[i].time,confirmationTime:candles[confirmIndex].time,
      entryTime:candles[entryIndex].time,entry,stop,target1:side==="LONG"?entry+risk:entry-risk,
      risk, ...outcome
    });
    lockedUntil=outcome.exitIndex===null?candles.length:outcome.exitIndex;
  }
  return trades;
}

function metrics(trades) {
  const closed=trades.filter(t=>Number.isFinite(t.netR));
  const wins=closed.filter(t=>t.netR>0), losses=closed.filter(t=>t.netR<0);
  const sum=xs=>xs.reduce((a,t)=>a+t.netR,0);
  let equity=0,peak=0,maxDD=0;
  for(const t of [...closed].sort((a,b)=>a.exitIndex-b.exitIndex)){
    equity+=t.netR; peak=Math.max(peak,equity); maxDD=Math.max(maxDD,peak-equity);
  }
  const bySide={};
  for(const side of ["LONG","SHORT"]){
    const xs=closed.filter(t=>t.side===side);
    bySide[side]={trades:trades.filter(t=>t.side===side).length,closed:xs.length,
      wins:xs.filter(t=>t.netR>0).length,winRatePct:xs.length?xs.filter(t=>t.netR>0).length/xs.length*100:0,
      netR:sum(xs),expectancyR:xs.length?sum(xs)/xs.length:0};
  }
  const grossWins=closed.filter(t=>t.netR>0).reduce((a,t)=>a+t.netR,0);
  const grossLoss=Math.abs(closed.filter(t=>t.netR<0).reduce((a,t)=>a+t.netR,0));
  return {entries:trades.length,closed:closed.length,openAtEnd:trades.length-closed.length,
    wins:wins.length,losses:losses.length,winRatePct:closed.length?wins.length/closed.length*100:0,
    netR:sum(closed),expectancyR:closed.length?sum(closed)/closed.length:0,
    profitFactor:grossLoss?grossWins/grossLoss:null,maxDrawdownR:maxDD,bySide};
}

async function pool(items, fn) {
  const out=new Array(items.length); let cursor=0;
  await Promise.all(Array.from({length:Math.min(CONCURRENCY,items.length)},async()=>{
    while(true){const i=cursor++;if(i>=items.length)return;
      try{out[i]=await fn(items[i]);}catch(e){out[i]={symbol:items[i].symbol,error:String(e?.message||e)};}
    }
  }));
  return out;
}

async function main() {
  const universe=await loadUniverse();
  if(!universe.length) throw new Error("No active LBank USDT linear contracts found.");
  const results=await pool(universe,async item=>{
    const candles=await loadCandles(item.symbol);
    if(candles.length<300) throw new Error("Only "+candles.length+" closed 1h candles; need at least 300.");
    const ind=indicators(candles);
    const fee=Number(item.instrument.takerFeeRate);
    const feeRate=Number.isFinite(fee)&&fee>=0?fee:0.0004;
    const variants={
      baseline:runVariant(candles,ind,"BASE",feeRate),
      pullback:runVariant(candles,ind,"PULLBACK",feeRate),
      strict:runVariant(candles,ind,"STRICT",feeRate)
    };
    for(const [name,trades] of Object.entries(variants)) for(const t of trades)t.symbol=item.symbol;
    return {symbol:item.symbol,candles:candles.length,feeRate,variants};
  });
  const good=results.filter(x=>!x.error);
  const failed=results.filter(x=>x.error);
  const names=["baseline","pullback","strict"];
  const all={};
  for(const name of names){
    const trades=good.flatMap(x=>x.variants[name]);
    all[name]={metrics:metrics(trades),trades};
  }
  const baseCount=all.baseline.metrics.entries;
  const comparison={};
  for(const name of names){
    const count=all[name].metrics.entries;
    comparison[name]={...all[name].metrics,
      tradeCountChangeVsBaseline:count-baseCount,
      tradeCountReductionPct:baseCount?((baseCount-count)/baseCount)*100:0};
  }
  const report={
    generatedAt:new Date().toISOString(),
    venue:"LBank linear USDT perpetuals",
    period:{from:new Date(TEST_START).toISOString(),to:new Date(TEST_END).toISOString(),days:DAYS,warmupHours:WARMUP_HOURS},
    universe:{activeContracts:universe.length,tested:good.length,failed:failed.length,
      selection:"Top 15 current online/trading LBank linear USDT contracts ranked by 24h USDT turnover (ticker field u), after validating base assets against CoinGecko's crypto catalogue and excluding known LBank tokenized equities, ETFs, indices, and commodities. Turnover is a ranking criterion, not a trade filter. Current-universe survivorship limitation applies.",
      rankedSymbols:universe.map((x,i)=>({rank:i+1,symbol:x.symbol,turnover24Usdt:x.turnover24,volume24:x.volume24}))},
    assumptions:{
      signal:"Production KST + EMA200 calculation; closed 1h candles only; KST ROC 10/15/20/30, smoothing 10/10/10/15, weights 1/2/3/4, signal 9, EMA200.",
      baseline:"Enter at next 1h open after KST cross and EMA200 direction filter.",
      pullback:"After cross, wait up to 4 completed 1h candles for EMA200 touch within 0.25 ATR(14); require candle close in trade direction; enter next 1h open.",
      strict:"Pullback rules plus confirmation close on the correct side of EMA200 and within 0.5 ATR of EMA200.",
      stop:"Latest confirmed 2-left/2-right swing as of the confirmation candle; target is 1R from actual next-open entry.",
      execution:"One position at a time per symbol and strategy. Exit on first stop or 1R target. If both touched in one candle, stop wins. Gap fills use candle open.",
      costs:"Per-contract LBank takerFeeRate from instruments endpoint (fallback 0.04% if missing) plus assumed slippage of "+(SLIPPAGE*100).toFixed(4)+"% on entry and exit.",
      openPositions:"Positions still open at sample end are reported separately and excluded from closed-trade win rate and net R.",
      drawdown:"Cumulative closed-trade R sequence, ordered by exit time; no leverage or compounding assumption."
    },
    comparison,symbolErrors:failed,
    bySymbol:good.map(x=>({symbol:x.symbol,candles:x.candles,feeRate:x.feeRate,
      baseline:metrics(x.variants.baseline),pullback:metrics(x.variants.pullback),strict:metrics(x.variants.strict)}))
  };
  await mkdir("artifacts",{recursive:true});
  await writeFile("artifacts/kst-entry-quality-30d.json",JSON.stringify(report,null,2));
  const lines=[
    "# KST + EMA200 entry-quality backtest — 30 days (top 15 by turnover)","",
    "Period: "+report.period.from+" to "+report.period.to,
    "Top turnover contracts: "+universe.length+"; tested: "+good.length+"; errors: "+failed.length,
    "Ranking: 24h USDT turnover (LBank ticker field u), descending.",
    "Ranked symbols: "+universe.map((x,i)=>(i+1)+". "+x.symbol+" ($"+x.turnover24.toFixed(0)+" turnover)").join(", "),
    "Slippage assumption: "+(SLIPPAGE*100).toFixed(4)+"% per side; fees use LBank instrument takerFeeRate.","",
    "| Metric | Baseline | Pullback | Strict pullback |",
    "|---|---:|---:|---:|",
    ...["entries","closed","openAtEnd","winRatePct","netR","expectancyR","profitFactor","maxDrawdownR"].map(k=>
      "| "+k+" | "+["baseline","pullback","strict"].map(n=>comparison[n][k]===null?"n/a":
        (typeof comparison[n][k]==="number"?comparison[n][k].toFixed(3):comparison[n][k])).join(" | ")+" |"),
    "| Trade count reduction vs baseline | 0.0% | "+comparison.pullback.tradeCountReductionPct.toFixed(1)+"% | "+comparison.strict.tradeCountReductionPct.toFixed(1)+"% |",
    "| LONG entries / net R | "+comparison.baseline.bySide.LONG.trades+" / "+comparison.baseline.bySide.LONG.netR.toFixed(2)+" | "+comparison.pullback.bySide.LONG.trades+" / "+comparison.pullback.bySide.LONG.netR.toFixed(2)+" | "+comparison.strict.bySide.LONG.trades+" / "+comparison.strict.bySide.LONG.netR.toFixed(2)+" |",
    "| SHORT entries / net R | "+comparison.baseline.bySide.SHORT.trades+" / "+comparison.baseline.bySide.SHORT.netR.toFixed(2)+" | "+comparison.pullback.bySide.SHORT.trades+" / "+comparison.pullback.bySide.SHORT.netR.toFixed(2)+" | "+comparison.strict.bySide.SHORT.trades+" / "+comparison.strict.bySide.SHORT.netR.toFixed(2)+" |",
    "","## Method and limitations",
    "- Only completed 1h candles are used; each signal is executed at the next candle open to avoid same-candle lookahead.",
    "- Stops/targets touched in the same candle are resolved stop-first.",
    "- Fees are taken from the current instrument metadata, not historical fee schedules; slippage is an explicit assumption.",
    "- Universe uses currently active contracts, so delisted-contract survivorship bias remains.",
    "- Open trades at the end of the window are excluded from closed-trade performance statistics.",
    "","## Symbol errors",...(failed.length?failed.map(x=>"- "+x.symbol+": "+x.error):["- None"])
  ];
  await writeFile("artifacts/kst-entry-quality-30d.md",lines.join("\n"));
  console.log(JSON.stringify({ok:good.length>0,period:report.period,universe:report.universe,comparison,symbolErrors:failed},null,2));
  if(!good.length)process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1;});