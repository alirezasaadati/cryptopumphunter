import fs from "node:fs/promises";

const BASE = "https://futures.kraken.com";
const DAYS = Number(process.env.BACKTEST_DAYS || 30);
const INTERVAL = process.env.INTERVAL || "15m";
const BAR_MS = 15 * 60_000;
const END = Date.now();
const START = END - DAYS * 86_400_000;
const ATR_LEN = 14;
const NEAR_ATR = 0.5;
const WICK_BODY = 2.0;
const MAX_BODY_RANGE = 0.30;
const RR = 2.0;
const SL_BUFFER_ATR = 0.1;
const INITIAL = 10_000;
const EQUITY_FRACTION = 0.10;
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function instruments() {
  const p = await getJson(`${BASE}/derivatives/api/v3/instruments`);
  return (p.instruments ?? p.result?.instruments ?? [])
    .filter(x => x.tradeable !== false && /^PF_/.test(x.symbol || ""));
}

async function candlesFor(symbol) {
  const out = [];
  const chunk = 450;
  let from = Math.floor(START / 1000);
  const end = Math.floor(END / 1000);
  while (from < end) {
    const to = Math.min(end, from + chunk * BAR_MS / 1000);
    const u = new URL(`${BASE}/api/charts/v1/trade/${encodeURIComponent(symbol)}/${INTERVAL}`);
    u.searchParams.set("from", String(from));
    u.searchParams.set("to", String(to));
    u.searchParams.set("count", String(chunk));
    const p = await getJson(u);
    if (!Array.isArray(p.candles)) throw new Error("Unexpected candles response");
    for (const c of p.candles) out.push({
      time: Number(c.time), open: +c.open, high: +c.high, low: +c.low, close: +c.close
    });
    from = to;
    await sleep(80);
  }
  const unique = new Map();
  for (const c of out) if ([c.time,c.open,c.high,c.low,c.close].every(Number.isFinite)) unique.set(c.time,c);
  return [...unique.values()].sort((a,b)=>a.time-b.time);
}

function atrs(cs) {
  const tr = cs.map((c,i)=>i===0 ? c.high-c.low :
    Math.max(c.high-c.low,Math.abs(c.high-cs[i-1].close),Math.abs(c.low-cs[i-1].close)));
  const a = Array(cs.length).fill(null);
  if (cs.length <= ATR_LEN) return a;
  let v = tr.slice(1,ATR_LEN+1).reduce((s,x)=>s+x,0)/ATR_LEN;
  a[ATR_LEN]=v;
  for(let i=ATR_LEN+1;i<cs.length;i++){v=(v*(ATR_LEN-1)+tr[i])/ATR_LEN;a[i]=v;}
  return a;
}

function previousDayLevels(cs) {
  const days = new Map();
  for (const c of cs) {
    const key = Math.floor(c.time / 86_400_000);
    const d = days.get(key) || {high:-Infinity,low:Infinity};
    d.high=Math.max(d.high,c.high); d.low=Math.min(d.low,c.low); days.set(key,d);
  }
  return cs.map(c=>{
    const key=Math.floor(c.time/86_400_000), prev=days.get(key-1);
    return prev ? {pdh:prev.high,pdl:prev.low} : null;
  });
}

function backtest(symbol, cs) {
  const atr=atrs(cs), levels=previousDayLevels(cs), trades=[];
  let equity=INITIAL, position=null, peak=INITIAL, maxDD=0;
  for(let i=ATR_LEN+1;i<cs.length-1;i++){
    const c=cs[i], a=atr[i], lv=levels[i];
    if(position){
      let exit=null,reason=null;
      if(position.dir===1){
        if(c.low<=position.sl){exit=position.sl;reason="SL";}
        else if(c.high>=position.tp){exit=position.tp;reason="TP";}
      }else{
        if(c.high>=position.sl){exit=position.sl;reason="SL";}
        else if(c.low<=position.tp){exit=position.tp;reason="TP";}
      }
      if(exit!==null){
        const pnl=(exit-position.entry)*position.qty*position.dir;
        equity+=pnl; trades.push({side:position.dir===1?"LONG":"SHORT",entry:position.entry,exit,reason,pnl});
        position=null;
      }
    }
    if(!position && a!==null && lv){
      const body=Math.abs(c.close-c.open), range=c.high-c.low;
      if(range>0){
        const upper=c.high-Math.max(c.open,c.close);
        const lower=Math.min(c.open,c.close)-c.low;
        const bullish=c.close>c.open && lower>=WICK_BODY*body && body<=MAX_BODY_RANGE*range;
        const bearish=c.close<c.open && upper>=WICK_BODY*body && body<=MAX_BODY_RANGE*range;
        const nearLow=Math.abs(c.low-lv.pdl)<=NEAR_ATR*a;
        const nearHigh=Math.abs(c.high-lv.pdh)<=NEAR_ATR*a;
        const longSignal=bullish&&nearLow, shortSignal=bearish&&nearHigh;
        // If both sides qualify on one candle, skip the ambiguous bar.
        if(longSignal!==shortSignal){
          const dir=longSignal?1:-1;
          const sl=dir===1?c.low-SL_BUFFER_ATR*a:c.high+SL_BUFFER_ATR*a;
          const risk=dir===1?c.close-sl:sl-c.close;
          const tp=c.close+dir*RR*risk;
          const entry=cs[i+1].open;
          if(risk>0 && (dir===1?entry>sl&&entry<tp:entry<sl&&entry>tp)){
            const qty=equity*EQUITY_FRACTION/entry;
            position={dir,entry,sl,tp,qty};
          }
        }
      }
    }
    peak=Math.max(peak,equity);
    if(peak>0)maxDD=Math.max(maxDD,(peak-equity)/peak*100);
  }
  if(position){
    const exit=cs.at(-1).close, pnl=(exit-position.entry)*position.qty*position.dir;
    equity+=pnl; trades.push({side:position.dir===1?"LONG":"SHORT",entry:position.entry,exit,reason:"EOD",pnl});
  }
  const wins=trades.filter(t=>t.pnl>0), losses=trades.filter(t=>t.pnl<0);
  const grossWin=wins.reduce((s,t)=>s+t.pnl,0),grossLoss=Math.abs(losses.reduce((s,t)=>s+t.pnl,0));
  const side=dir=>{const xs=trades.filter(t=>t.side===dir);return {trades:xs.length,wins:xs.filter(t=>t.pnl>0).length,netPnl:xs.reduce((s,t)=>s+t.pnl,0)};};
  return {symbol,bars:cs.length,trades:trades.length,wins:wins.length,losses:losses.length,
    winRate:trades.length?wins.length/trades.length*100:0,netPnl:equity-INITIAL,
    returnPct:(equity/INITIAL-1)*100,profitFactor:grossLoss?grossWin/grossLoss:null,
    maxDrawdownPct:maxDD,long:side("LONG"),short:side("SHORT")};
}

async function pool(items,fn){
  let next=0;const results=Array(items.length);
  await Promise.all(Array.from({length:CONCURRENCY},async()=>{
    while(next<items.length){const i=next++;try{results[i]=await fn(items[i]);}
      catch(e){results[i]={symbol:items[i].symbol,error:String(e)};}}
  }));
  return results;
}

const listed=await instruments();
console.log(`Loaded ${listed.length} Kraken Futures linear perpetuals; fetching ${DAYS} days of ${INTERVAL} candles.`);
const raw=await pool(listed,async inst=>{
  const cs=await candlesFor(inst.symbol);
  console.log(`Fetched ${inst.symbol}: ${cs.length} candles`);
  return {symbol:inst.symbol,candles:cs};
});
const successful=raw.filter(x=>x?.candles?.length);
const results=successful.map(x=>backtest(x.symbol,x.candles));
const failed=raw.filter(x=>x?.error).map(x=>({symbol:x.symbol,error:x.error}));
const totalTrades=results.reduce((s,x)=>s+x.trades,0);
const wins=results.reduce((s,x)=>s+x.wins,0);
const pnl=results.reduce((s,x)=>s+x.netPnl,0);
const gp=results.reduce((s,x)=>s+(x.netPnl>0?x.netPnl:0),0);
const gl=Math.abs(results.reduce((s,x)=>s+(x.netPnl<0?x.netPnl:0),0));
const totalInitial=results.length*INITIAL;
const report={
  generatedAt:new Date().toISOString(),source:"Kraken Futures public API",timeframe:INTERVAL,
  periodDays:DAYS,periodStart:new Date(START).toISOString(),periodEnd:new Date(END).toISOString(),
  timezoneForDailyLevels:"UTC",marketsListed:listed.length,marketsTested:results.length,marketsFailed:failed.length,
  assumptions:{initialCapitalPerMarket:INITIAL,positionSizePctEquity:EQUITY_FRACTION*100,
    commissionPctPerSide:0,atrLength:ATR_LEN,nearLevelAtr:NEAR_ATR,minWickBodyRatio:WICK_BODY,
    maxBodyPctOfRange:MAX_BODY_RANGE,riskReward:RR,stopBufferAtr:SL_BUFFER_ATR,
    dailyLevels:"previous completed UTC calendar day",entry:"next candle open",
    stopTarget:"fixed from signal candle close as in Pine code",sameBarStopTarget:"stop-first conservative",
    positionHandling:"one open position per market; new signals ignored while in a trade",
    ambiguousBothSides:"skip bar",openPositionAtEnd:"marked to final close"},
  summary:{trades:totalTrades,wins,losses:totalTrades-wins,winRate:totalTrades?wins/totalTrades*100:0,
    netPnlAcrossIndependentMarkets:pnl,combinedInitialCapital:totalInitial,
    returnPctOnCombinedInitialCapital:totalInitial?pnl/totalInitial*100:0,
    profitFactor:gl?gp/gl:null,
    averageMarketReturnPct:results.length?results.reduce((s,x)=>s+x.returnPct,0)/results.length:0,
    averageMarketMaxDrawdownPct:results.length?results.reduce((s,x)=>s+x.maxDrawdownPct,0)/results.length:0,
    long:{trades:results.reduce((s,x)=>s+x.long.trades,0),wins:results.reduce((s,x)=>s+x.long.wins,0),netPnl:results.reduce((s,x)=>s+x.long.netPnl,0)},
    short:{trades:results.reduce((s,x)=>s+x.short.trades,0),wins:results.reduce((s,x)=>s+x.short.wins,0),netPnl:results.reduce((s,x)=>s+x.short.netPnl,0)}},
  topMarkets:[...results].sort((a,b)=>b.netPnl-a.netPnl).slice(0,10),
  bottomMarkets:[...results].sort((a,b)=>a.netPnl-b.netPnl).slice(0,10),
  perMarket:results,failed
};
await fs.mkdir("reports",{recursive:true});
await fs.writeFile("reports/kraken-pinbar-pdh-pdl-30d.json",JSON.stringify(report,null,2));
console.log(JSON.stringify({summary:report.summary,marketsTested:report.marketsTested,marketsFailed:report.marketsFailed},null,2));
