import fs from "node:fs/promises";

const BASE = "https://futures.kraken.com";
const INTERVAL = "15m";
const BAR = 15 * 60_000;
const HTF = 4 * 60 * 60_000;
const DAYS = Number(process.env.BACKTEST_DAYS || 30);
const START = Date.now() - DAYS * 86400_000;
const END = Date.now();
const FEE = 0.0005;
const INITIAL = 10000;
const RISK_ALLOC = 0.10;
const RR = 2;
const ATR_LEN = 14;
const ATR_MULT = 1;
const BODY_MULT = 1.5;
const MAX_AGE = 100;
const CONCURRENCY = 5;

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function loadInstruments() {
  const j = await getJson(`${BASE}/derivatives/api/v3/instruments`);
  const xs = j.instruments ?? j.result?.instruments ?? [];
  return xs.filter(x => x.tradeable !== false && /^PF_/.test(x.symbol || ""));
}
async function loadCandles(symbol) {
  const out = [];
  const chunk = 450;
  let from = Math.floor(START / 1000);
  const end = Math.floor(END / 1000);
  while (from < end) {
    const to = Math.min(end, from + chunk * BAR / 1000);
    const u = new URL(`${BASE}/api/charts/v1/trade/${encodeURIComponent(symbol)}/${INTERVAL}`);
    u.searchParams.set("from", String(from));
    u.searchParams.set("to", String(to));
    u.searchParams.set("count", String(chunk));
    const j = await getJson(u);
    if (!Array.isArray(j.candles)) throw new Error("Unexpected candles response");
    for (const x of j.candles) out.push({
      time: Number(x.time), open: +x.open, high: +x.high, low: +x.low,
      close: +x.close, volume: +x.volume
    });
    if (to <= from) break;
    from = to;
    await sleep(80);
  }
  const m = new Map();
  for (const x of out) if ([x.time,x.open,x.high,x.low,x.close].every(Number.isFinite)) m.set(x.time,x);
  return [...m.values()].sort((a,b)=>a.time-b.time);
}
function atrSeries(c, n=14) {
  const tr = c.map((x,i) => i===0 ? x.high-x.low : Math.max(x.high-x.low,Math.abs(x.high-c[i-1].close),Math.abs(x.low-c[i-1].close)));
  const a = Array(c.length).fill(null);
  if (c.length <= n) return a;
  let v = tr.slice(1,n+1).reduce((s,x)=>s+x,0)/n;
  a[n]=v;
  for(let i=n+1;i<c.length;i++){ v=(v*(n-1)+tr[i])/n; a[i]=v; }
  return a;
}
function htfEmaAt(c) {
  const groups = new Map();
  for (const x of c) {
    const bucket = Math.floor((x.time + BAR) / HTF) * HTF;
    const z = groups.get(bucket) || {time:bucket, open:x.open, high:x.high, low:x.low, close:x.close, count:0};
    z.high=Math.max(z.high,x.high); z.low=Math.min(z.low,x.low); z.close=x.close; z.count++;
    groups.set(bucket,z);
  }
  const bars=[...groups.values()].sort((a,b)=>a.time-b.time);
  let ema=null; const map=new Map(); const k=2/(50+1);
  for(const b of bars){ ema=ema===null?b.close:(b.close*k+ema*(1-k)); map.set(b.time,ema); }
  let last=null, idx=0;
  const result=[];
  for(const x of c){
    const closeTime=x.time+BAR;
    while(idx<bars.length && bars[idx].time<=closeTime){ last=map.get(bars[idx].time); idx++; }
    result.push(last);
  }
  return result;
}
function backtest(symbol,c) {
  if(c.length<100) return null;
  const atr=atrSeries(c,ATR_LEN), htf=htfEmaAt(c);
  const zones=[];
  let equity=INITIAL, pos=null;
  const trades=[];
  for(let i=2;i<c.length-1;i++){
    const x=c[i], prev=c[i-1], a=atr[i];
    if(a!==null){
      if(x.low>c[i-2].high) zones.push({top:x.low,bot:c[i-2].high,bull:true,idx:i,active:true});
      if(x.high<c[i-2].low) zones.push({top:c[i-2].low,bot:x.high,bull:false,idx:i,active:true});
    }
    // Resolve open position on this candle; if both stop and target trade, use conservative stop-first.
    if(pos){
      let exit=null, why=null;
      if(pos.dir===1){
        if(x.low<=pos.sl){exit=pos.sl;why="SL";}
        else if(x.high>=pos.tp){exit=pos.tp;why="TP";}
      } else {
        if(x.high>=pos.sl){exit=pos.sl;why="SL";}
        else if(x.low<=pos.tp){exit=pos.tp;why="TP";}
      }
      if(exit!==null){
        const gross=(exit-pos.entry)*pos.qty*pos.dir;
        const fees=(pos.entry*pos.qty+exit*pos.qty)*FEE;
        const net=gross-fees; equity+=net;
        trades.push({symbol,side:pos.dir===1?"LONG":"SHORT",signalTime:new Date(pos.signalTime).toISOString(),entryTime:new Date(pos.entryTime).toISOString(),exitTime:new Date(x.time+BAR).toISOString(),entry:pos.entry,exit,sl:pos.sl,tp:pos.tp,result:why,gross,fees,net,equity});
        pos=null;
      }
    }
    let dir=0, sl=null,tp=null, typ="";
    if(a!==null && htf[i]!==null){
      for(const z of zones){
        if(!z.active) continue;
        if(i-z.idx>MAX_AGE){z.active=false;continue;}
        const trendUp=x.close>htf[i], trendDown=x.close<htf[i];
        if(!z.bull && x.close>z.top && prev.close<=z.top){
          const strong=(x.close-x.open)>a*BODY_MULT;
          if(trendUp&&strong&&dir===0){dir=1;typ="IFVG Breakaway Long";sl=z.bot-a*ATR_MULT;tp=x.close+(x.close-sl)*RR;z.active=false;}
        }
        if(z.bull && x.close<z.bot && prev.close>=z.bot){
          const strong=(x.open-x.close)>a*BODY_MULT;
          if(trendDown&&strong&&dir===0){dir=-1;typ="IFVG Breakaway Short";sl=z.top+a*ATR_MULT;tp=x.close-(sl-x.close)*RR;z.active=false;}
        }
        if(z.bull && x.close>z.top && prev.close<=z.top){
          const strong=(x.close-x.open)>a*BODY_MULT;
          if(strong&&trendUp&&dir===0){dir=1;typ="FVG Breakaway Long";sl=z.bot-a*ATR_MULT;tp=x.close+(x.close-sl)*RR;z.active=false;}
        }
        if(!z.bull && x.close<z.bot && prev.close>=z.bot){
          const strong=(x.open-x.close)>a*BODY_MULT;
          if(strong&&trendDown&&dir===0){dir=-1;typ="FVG Breakaway Short";sl=z.top+a*ATR_MULT;tp=x.close-(sl-x.close)*RR;z.active=false;}
        }
      }
    }
    // TradingView default market-order behavior: signal at close, fill at next candle open.
    if(dir!==0 && !pos && i+1<c.length){
      const entry=c[i+1].open;
      const risk=Math.abs(entry-sl);
      if(risk>0 && Number.isFinite(tp) && ((dir===1&&sl<entry&&tp>entry)||(dir===-1&&sl>entry&&tp<entry))){
        const notional=equity*RISK_ALLOC;
        const qty=notional/entry;
        const adjustedTp=dir===1?entry+(entry-sl)*RR:entry-(sl-entry)*RR;
        pos={dir,entry,sl,tp:adjustedTp,qty,signalTime:x.time+BAR,entryTime:c[i+1].time+BAR,type:typ};
      }
    }
  }
  if(pos){
    const x=c.at(-1), exit=x.close;
    const gross=(exit-pos.entry)*pos.qty*pos.dir;
    const fees=(pos.entry*pos.qty+exit*pos.qty)*FEE;
    const net=gross-fees; equity+=net;
    trades.push({symbol,side:pos.dir===1?"LONG":"SHORT",signalTime:new Date(pos.signalTime).toISOString(),entryTime:new Date(pos.entryTime).toISOString(),exitTime:new Date(x.time+BAR).toISOString(),entry:pos.entry,exit,sl:pos.sl,tp:pos.tp,result:"EOD",gross,fees,net,equity});
  }
  const wins=trades.filter(t=>t.net>0);
  const grossProfit=trades.filter(t=>t.net>0).reduce((s,t)=>s+t.net,0);
  const grossLoss=Math.abs(trades.filter(t=>t.net<0).reduce((s,t)=>s+t.net,0));
  return {symbol,candles:c.length,trades:trades.length,wins:wins.length,losses:trades.length-wins.length,winRate:trades.length?100*wins.length/trades.length:0,netPnl:equity-INITIAL,returnPct:(equity/INITIAL-1)*100,profitFactor:grossLoss?grossProfit/grossLoss:null,finalEquity:equity,tradeLog:trades};
}
async function pool(items,fn,n){
  let p=0; const out=[];
  await Promise.all(Array.from({length:n},async()=>{while(p<items.length){const i=p++;try{out[i]=await fn(items[i]);}catch(e){out[i]={symbol:items[i].symbol,error:String(e)};}}}));
  return out;
}
async function main(){
  const instruments=await loadInstruments();
  const raw=await pool(instruments,async ins=>{const c=await loadCandles(ins.symbol);return backtest(ins.symbol,c);},CONCURRENCY);
  const results=raw.filter(Boolean);
  const summaries=results.filter(x=>!x.error).sort((a,b)=>b.netPnl-a.netPnl);
  const totalTrades=summaries.reduce((s,x)=>s+x.trades,0);
  const totalWins=summaries.reduce((s,x)=>s+x.wins,0);
  const report={generatedAt:new Date().toISOString(),venue:"Kraken Futures",timeframe:INTERVAL,higherTimeframe:"4h EMA50",periodDays:DAYS,initialCapitalPerInstrument:INITIAL,positionSizePct:RISK_ALLOC*100,commissionPctPerSide:FEE*100,parameters:{fvgMaxAge:MAX_AGE,atrLength:ATR_LEN,atrStopMultiplier:ATR_MULT,breakawayBodyAtrMultiple:BODY_MULT,rewardRisk:RR},instrumentCount:instruments.length,successCount:summaries.length,errorCount:results.filter(x=>x.error).length,totalTrades,totalWins,totalLosses:totalTrades-totalWins,aggregateWinRate:totalTrades?100*totalWins/totalTrades:0,results:summaries,errors:results.filter(x=>x.error)};
  await fs.mkdir("reports",{recursive:true});
  await fs.writeFile("reports/kraken-strategy-backtest.json",JSON.stringify(report,null,2));
  console.log(JSON.stringify({instrumentCount:report.instrumentCount,successCount:report.successCount,errorCount:report.errorCount,totalTrades,aggregateWinRate:report.aggregateWinRate,top:summaries.slice(0,10).map(({symbol,trades,winRate,netPnl,returnPct,profitFactor})=>({symbol,trades,winRate,netPnl,returnPct,profitFactor}))},null,2));
}
main().catch(e=>{console.error(e);process.exit(1);});
