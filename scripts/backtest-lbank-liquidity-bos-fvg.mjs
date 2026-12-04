import { mkdir, writeFile } from "node:fs/promises";

const BASE = "https://openapi.lbank.com";
const DAYS = 30;
const SYMBOL_LIMIT = Number(process.env.BACKTEST_SYMBOLS || 20);
const FEE = Number(process.env.BACKTEST_FEE || 0.0005);
const SLIPPAGE = Number(process.env.BACKTEST_SLIPPAGE || 0.0003);
const MAX_HOLD_BARS = 240;
const TIMEFRAMES = [
  { key: "15m", interval: "15m", ms: 15 * 60_000 },
  { key: "1h", interval: "1h", ms: 60 * 60_000 },
  { key: "4h", interval: "4h", ms: 4 * 60 * 60_000 }
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function postJson(path, payload) {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "ex-timestamp": String(Date.now() * 1_000_000) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`LBank HTTP ${response.status}: ${body.slice(0, 250)}`);
  let json;
  try { json = JSON.parse(body); } catch { throw new Error("LBank returned invalid JSON"); }
  if (Number(json.code) !== 200) throw new Error(`LBank API error ${json.code}: ${json.message || body.slice(0, 200)}`);
  return json;
}
function normalize(list, intervalMs) {
  const rows = (Array.isArray(list) ? list : []).map(x => ({
    time: Number(x.timestamp), open: Number(x.open), high: Number(x.high),
    low: Number(x.low), close: Number(x.close), volume: Number(x.qty ?? 0)
  })).filter(c => Number.isFinite(c.time) && [c.open,c.high,c.low,c.close].every(Number.isFinite) &&
    c.open > 0 && c.low > 0 && c.high >= Math.max(c.open,c.close) && c.low <= Math.min(c.open,c.close))
    .sort((a,b) => a.time-b.time);
  const seen = new Set();
  return rows.filter(c => {
    if (seen.has(c.time) || c.time + intervalMs > Date.now()) return false;
    seen.add(c.time); return true;
  });
}
async function fetchCandles(symbol, tf, from, to) {
  const all = [];
  // LBank's documented startTime-only mode pages backward, up to 1,000 bars.
  let cursor = to;
  for (let page = 0; page < 12 && cursor >= from; page++) {
    const data = await postJson("/api/v3/market/kline", {
      category: "linear", symbol, interval: tf.interval,
      startTime: cursor, limit: 1000, type: "mark"
    });
    const list = data?.data?.list;
    if (!Array.isArray(list) || list.length === 0) break;
    const batch = normalize(list, tf.ms);
    if (!batch.length) break;
    all.push(...batch);
    const oldest = Math.min(...batch.map(c => c.time));
    if (oldest <= from || batch.length < 1000) break;
    if (oldest >= cursor) throw new Error(`${symbol} ${tf.key}: pagination did not move backward`);
    cursor = oldest - 1;
    await sleep(120);
  }
  const map = new Map(all.filter(c => c.time >= from && c.time <= to).map(c => [c.time,c]));
  return [...map.values()].sort((a,b)=>a.time-b.time);
}
function pivots(candles, left=2, right=2) {
  const highs=[], lows=[];
  for (let i=left;i<candles.length-right;i++) {
    const c=candles[i], before=candles.slice(i-left,i), after=candles.slice(i+1,i+right+1);
    if (before.every(x=>c.high>x.high) && after.every(x=>c.high>=x.high)) highs.push({i,price:c.high});
    if (before.every(x=>c.low<x.low) && after.every(x=>c.low<=x.low)) lows.push({i,price:c.low});
  }
  return {highs,lows};
}
const pctDiff=(a,b)=>Math.abs(a-b)/Math.max(Math.abs(a),Math.abs(b));
function findEqualPair(list, at, tolerance=0.0018, lookback=160) {
  const eligible=list.filter(p=>p.i<=at-2 && p.i>=at-lookback);
  if (eligible.length<2) return null;
  const last=eligible.at(-1);
  for (let j=eligible.length-2;j>=0;j--) {
    if (pctDiff(last.price,eligible[j].price)<=tolerance) return {level:(last.price+eligible[j].price)/2, pivots:[eligible[j],last]};
  }
  return null;
}
function simulate(candles, signal, startIndex) {
  const dir=signal.side==="LONG"?1:-1, entry=signal.entry1, stop=signal.stop;
  const risk=dir===1?entry-stop:stop-entry;
  if (!(risk>0)) return null;
  const entryFill=entry*(1+dir*SLIPPAGE);
  const target=entry + dir*risk*2;
  let entered=false, entryIndex=-1, entry2Touched=false;
  for(let i=startIndex;i<Math.min(candles.length,startIndex+MAX_HOLD_BARS);i++){
    const c=candles[i];
    if(!entered){
      const touched=dir===1?c.low<=entry:c.high>=entry;
      if(!touched) continue;
      entered=true; entryIndex=i;
      const second=signal.entry2;
      entry2Touched=dir===1?c.low<=second:c.high>=second;
    } else if(!entry2Touched) {
      entry2Touched=dir===1?c.low<=signal.entry2:c.high>=signal.entry2;
    }
    const stopHit=dir===1?c.low<=stop:c.high>=stop;
    const targetHit=dir===1?c.high>=target:c.low<=target;
    // Conservative OHLC convention: if both barriers occur in one candle, count stop first.
    if(stopHit) return result("STOP",stop,i);
    if(targetHit) return result("TP2R",target,i);
  }
  return entered ? result("TIME_EXIT",candles[Math.min(candles.length-1,startIndex+MAX_HOLD_BARS-1)].close,Math.min(candles.length-1,startIndex+MAX_HOLD_BARS-1)) : null;
  function result(reason,rawExit,index){
    const exitFill=rawExit*(1-dir*SLIPPAGE);
    const grossR=dir*(exitFill-entryFill)/risk;
    const feeR=FEE*(entryFill+exitFill)/risk;
    return {reason,netR:grossR-feeR,entryTime:candles[entryIndex].time,exitTime:candles[index].time,
      entry1:signal.entry1,entry2:signal.entry2,stop,target,entry2Touched};
  }
}
function detectSignals(candles) {
  const sw=pivots(candles), signals=[];
  let activeSweep=null, lastTradeExit=-1;
  for(let i=20;i<candles.length-2;i++){
    if(i<=lastTradeExit) continue;
    const c=candles[i];
    // Sweep equal lows/highs first; sweep candle must reclaim the pooled level.
    const eqLow=findEqualPair(sw.lows,i), eqHigh=findEqualPair(sw.highs,i);
    if(eqLow && c.low<eqLow.level && c.close>eqLow.level) activeSweep={side:"LONG",index:i,level:eqLow.level};
    if(eqHigh && c.high>eqHigh.level && c.close<eqHigh.level) activeSweep={side:"SHORT",index:i,level:eqHigh.level};
    if(!activeSweep || i-activeSweep.index>48 || i-activeSweep.index<2) continue;
    // BOS breaks the latest confirmed structure before the BOS candle; that pivot may predate the sweep.
    const priorHigh=[...sw.highs].reverse().find(p=>p.i<i-2);
    const priorLow=[...sw.lows].reverse().find(p=>p.i<i-2);
    if(activeSweep.side==="LONG" && priorHigh && c.close>priorHigh.price && c.close>c.open){
      // The BOS impulse candle itself must complete a three-candle bullish FVG.
      const left=candles[i-2];
      if(left.high<c.low){
        const zoneLow=left.high, zoneHigh=c.low, entry1=zoneHigh, entry2=(zoneLow+zoneHigh)/2;
        const lastLow=[...sw.lows].reverse().find(p=>p.i<i);
        if(lastLow && entry1>lastLow.price){
          signals.push({side:"LONG",signalIndex:i,entry1,entry2,stop:lastLow.price,fvgLow:zoneLow,fvgHigh:zoneHigh});
          activeSweep=null; continue;
        }
      }
    }
    if(activeSweep?.side==="SHORT" && priorLow && c.close<priorLow.price && c.close<c.open){
      const left=candles[i-2];
      if(left.low>c.high){
        const zoneLow=c.high, zoneHigh=left.low, entry1=zoneLow, entry2=(zoneLow+zoneHigh)/2;
        const lastHigh=[...sw.highs].reverse().find(p=>p.i<i);
        if(lastHigh && lastHigh.price>entry1){
          signals.push({side:"SHORT",signalIndex:i,entry1,entry2,stop:lastHigh.price,fvgLow:zoneLow,fvgHigh:zoneHigh});
          activeSweep=null; continue;
        }
      }
    }
  }
  return signals;
}
function metrics(trades){
  const wins=trades.filter(t=>t.netR>0), losses=trades.filter(t=>t.netR<0);
  const grossWin=wins.reduce((s,t)=>s+t.netR,0), grossLoss=Math.abs(losses.reduce((s,t)=>s+t.netR,0));
  let eq=0,peak=0,dd=0; for(const t of trades){eq+=t.netR;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq);}
  return {trades:trades.length,wins:wins.length,losses:losses.length,winRatePct:trades.length?wins.length/trades.length*100:0,
    netR:trades.reduce((s,t)=>s+t.netR,0),expectancyR:trades.length?trades.reduce((s,t)=>s+t.netR,0)/trades.length:0,
    profitFactor:grossLoss?grossWin/grossLoss:grossWin?null:0,maxDrawdownR:dd,
    entry2Touched:trades.filter(t=>t.entry2Touched).length, takeProfits:wins.length};
}
async function runTimeframe(tf, symbols, start, end) {
  const allTrades=[], symbolRows=[], errors=[];
  for(const item of symbols){
    try{
      const candles=await fetchCandles(item.s,tf,start-20*tf.ms,end);
      if(candles.length<60) throw new Error("insufficient candles: "+candles.length);
      const signals=detectSignals(candles).filter(s=>candles[s.signalIndex].time>=start && candles[s.signalIndex].time<end);
      const trades=[]; let available=0;
      for(const s of signals){
        const trade=simulate(candles,s,s.signalIndex+1);
        if(!trade) continue;
        if(trade.entryTime<start || trade.entryTime>=end || trade.entryTime<available) continue;
        trade.symbol=item.s; trade.side=s.side; trade.signalTime=candles[s.signalIndex].time;
        trade.fvgLow=s.fvgLow; trade.fvgHigh=s.fvgHigh;
        trades.push(trade); available=candles.findIndex(c=>c.time===trade.exitTime)+1;
      }
      allTrades.push(...trades); symbolRows.push({symbol:item.s,candles:candles.length,signals:signals.length,metrics:metrics(trades)});
    }catch(error){errors.push({symbol:item.s,error:String(error.message||error)});symbolRows.push({symbol:item.s,error:String(error.message||error)});}
  }
  return {timeframe:tf.key,metrics:metrics(allTrades),symbols:symbolRows,errors,trades:allTrades.sort((a,b)=>a.entryTime-b.entryTime)};
}
async function main(){
  const end=Date.now(), start=end-DAYS*86400_000;
  const tickers=await postJson("/api/v3/market/tickers-full",{category:"linear"});
  const list=tickers?.data?.list;
  if(!Array.isArray(list)) throw new Error("LBank linear tickers response missing data.list");
  // Keep crypto underlyings only; LBank's linear list also includes tokenized equities/commodities.
  const cryptoBases = new Set(("BTC ETH SOL XRP DOGE BNB ADA LINK AVAX LTC BCH DOT UNI SUI APT HYPE ZEC XLM TRX TON NEAR ATOM ETC FIL AAVE OP ARB INJ SEI PEPE SHIB WIF BONK FET RENDER TAO ICP CRO MNT TIA JUP ONDO MKR CRV LDO ENA PENDLE POL KAS XMR EGLD VET ALGO").split(" "));
  const symbols=list.filter(x=>{
      const s=String(x.s||"").toUpperCase();
      const base=s.endsWith("USDT")?s.slice(0,-4):"";
      return /^[A-Z0-9]+USDT$/.test(s) && cryptoBases.has(base) && Number(x.c)>0 && Number(x.u)>0;
    })
    .sort((a,b)=>Number(b.u)-Number(a.u)).slice(0,SYMBOL_LIMIT);
  if(!symbols.length) throw new Error("No USDT linear contracts found in LBank ticker response");
  const results=[];
  for(const tf of TIMEFRAMES) results.push(await runTimeframe(tf,symbols,start,end));
  const report={generatedAt:new Date().toISOString(),venue:"LBank linear perpetual futures",period:{from:new Date(start).toISOString(),to:new Date(end).toISOString(),days:DAYS},
    settings:{symbolsRequested:SYMBOL_LIMIT,symbolsSelected:symbols.map(x=>x.s),feePerSidePct:FEE*100,slippagePerSidePct:SLIPPAGE*100,
      rewardRisk:2,entry1:"FVG near edge",entry2:"FVG midpoint; informational only, does not alter entry-1 outcome",
      stop:"last confirmed swing before BOS",sameCandleRule:"stop first",maxHoldBars:MAX_HOLD_BARS,
      equalLevelTolerancePct:0.18,minEqualPivots:2,bos:"body close beyond prior confirmed swing",fvg:"must be formed by BOS candle's three-candle impulse",
      universeBias:"top symbols selected by current 24h turnover; survivorship bias applies",funding:"excluded"},
    comparisons:results.map(r=>({timeframe:r.timeframe,...r.metrics,errors:r.errors.length})),results};
  await mkdir("artifacts",{recursive:true});
  await writeFile("artifacts/lbank-liquidity-bos-fvg-30d.json",JSON.stringify(report,null,2));
  const rows=["# LBank 30-day Liquidity → BOS → FVG backtest","",`Period: ${report.period.from} to ${report.period.to}`,"",
    "| Timeframe | Trades | Win rate | Net R | Expectancy | Profit factor | Max DD | Entry 2 touched | Errors |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...results.map(r=>`| ${r.timeframe} | ${r.metrics.trades} | ${r.metrics.winRatePct.toFixed(2)}% | ${r.metrics.netR.toFixed(2)}R | ${r.metrics.expectancyR.toFixed(3)}R | ${r.metrics.profitFactor===null?"n/a":r.metrics.profitFactor.toFixed(2)} | ${r.metrics.maxDrawdownR.toFixed(2)}R | ${r.metrics.entry2Touched} | ${r.errors.length} |`),
    "","## Assumptions","- Entry 1 is the near edge of the FVG on a retracement; Entry 2 is the FVG midpoint and is tracked but excluded from P&L because its management is discretionary.",
    "- TP is 2R from Entry 1. Stop is the last confirmed swing before BOS. Same-candle stop/target ambiguity is resolved conservatively as stop first.",
    "- Fees/slippage are configurable estimates; funding and partial fills are excluded. Universe uses current turnover and is subject to survivorship bias.","",
    "## Symbol-level results"];
  for(const r of results){rows.push("",`### ${r.timeframe}`,"","| Symbol | Trades | Win rate | Net R | Expectancy |","|---|---:|---:|---:|---:|",
    ...r.symbols.map(s=>s.error?`| ${s.symbol} | — | — | — | error: ${s.error.replaceAll("|","/")} |`:`| ${s.symbol} | ${s.metrics.trades} | ${s.metrics.winRatePct.toFixed(1)}% | ${s.metrics.netR.toFixed(2)}R | ${s.metrics.expectancyR.toFixed(3)}R |`));}
  await writeFile("artifacts/lbank-liquidity-bos-fvg-30d.md",rows.join("\n"));
  console.log(JSON.stringify({ok:true,period:report.period,comparisons:report.comparisons},null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
