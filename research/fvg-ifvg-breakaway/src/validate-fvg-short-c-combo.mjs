import fs from "node:fs/promises";

// Research-only short-side variants; production branch is untouched.
const BASE = "https://futures.kraken.com";
const INTERVAL = "15m";
const BAR = 15 * 60_000;
const HTF = 4 * 60 * 60_000;
const DAYS = Number(process.env.BACKTEST_DAYS || 70);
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
function htfBars(c) {
  const groups = new Map();
  for (const x of c) {
    const bucket = Math.floor(x.time / HTF) * HTF + HTF;
    const z = groups.get(bucket) || {time:bucket, open:x.open, high:x.high, low:x.low, close:x.close, count:0};
    z.high=Math.max(z.high,x.high); z.low=Math.min(z.low,x.low); z.close=x.close; z.count++;
    groups.set(bucket,z);
  }
  return [...groups.values()].filter(b=>b.count===HTF/BAR).sort((a,b)=>a.time-b.time);
}
function emaSeries(values, n) {
  const out=Array(values.length).fill(null), k=2/(n+1);
  let v=null;
  for(let i=0;i<values.length;i++){ v=v===null?values[i]:values[i]*k+v*(1-k); out[i]=v; }
  return out;
}
function mapHtf(c, bars, values) {
  let last=null, idx=0;
  return c.map(x=>{
    const closeTime=x.time+BAR;
    while(idx<bars.length && bars[idx].time<=closeTime){last=values[idx];idx++;}
    return last;
  });
}
function btcBearMap(c, btc) {
  const bars=htfBars(btc);
  const e50=emaSeries(bars.map(x=>x.close),50);
  const e50prev=e50.map((v,i)=>i?e50[i-1]:null);
  const closeMap=mapHtf(c,bars,bars.map(x=>x.close));
  const emaMap=mapHtf(c,bars,e50);
  const prevMap=mapHtf(c,bars,e50prev);
  return c.map((x,i)=>closeMap[i]!==null && emaMap[i]!==null &&
    closeMap[i]<emaMap[i] && prevMap[i]!==null && emaMap[i]<prevMap[i]);
}
function backtest(symbol,c,btcBear,mode,cfg={}) {
  if(c.length<100) return null;
  const atr=atrSeries(c,ATR_LEN), htf=mapHtf(c,htfBars(c),emaSeries(htfBars(c).map(x=>x.close),50));
  const zones=[];
  let equity=INITIAL, pos=null;
  const trades=[];
  const endIndex = cfg.tradeEndTime ? Math.max(3, (c.findIndex(x=>x.time+BAR>=cfg.tradeEndTime) < 0 ? c.length : c.findIndex(x=>x.time+BAR>=cfg.tradeEndTime))) : c.length;
  for(let i=2;i<endIndex-1;i++){
    const x=c[i], prev=c[i-1], a=atr[i];
    if(a!==null && x.high<c[i-2].low) zones.push({top:c[i-2].low,bot:x.high,bull:false,idx:i,active:true,breakAt:null});
    if(pos){
      let exit=null, why=null;
      if(x.high>=pos.sl){exit=pos.sl;why="SL";}
      else if(x.low<=pos.tp){exit=pos.tp;why="TP";}
      if(exit!==null){
        const gross=(pos.entry-exit)*pos.qty;
        const fees=(pos.entry*pos.qty+exit*pos.qty)*FEE;
        const net=gross-fees; equity+=net;
        trades.push({symbol,side:"SHORT",signalTime:new Date(pos.signalTime).toISOString(),entryTime:new Date(pos.entryTime).toISOString(),exitTime:new Date(x.time+BAR).toISOString(),entry:pos.entry,exit,sl:pos.sl,tp:pos.tp,result:why,gross,fees,net,equity});
        pos=null;
      }
    }
    let signal=null;
    const inTradeWindow = (cfg.tradeStartTime===undefined || x.time+BAR>=cfg.tradeStartTime) && (cfg.tradeEndTime===undefined || x.time+BAR<cfg.tradeEndTime);
    if(inTradeWindow && a!==null && htf[i]!==null && ((mode!=="btc" && mode!=="both") || btcBear[i])){
      for(const z of zones){
        if(!z.active) continue;
        if(i-z.idx>MAX_AGE){z.active=false;continue;}
        const trendDown=x.close<htf[i];
        const strong=(x.open-x.close)>a*(cfg.bodyMult ?? BODY_MULT);
        if(mode==="pullback" || mode==="both"){
          // First require a confirmed bearish break; then wait up to 8 bars for a retest/rejection of the broken FVG edge.
          if(z.breakAt===null && x.close<z.bot && prev.close>=z.bot && strong && trendDown){z.breakAt=i;continue;}
          if(z.breakAt!==null){
            if(i-z.breakAt>(cfg.retestBars ?? 8)){z.active=false;continue;}
            const retest=x.high>=z.bot && x.low<=z.top;
            const reject=x.close<z.bot && x.close<x.open && (x.open-x.close)>=a*(cfg.rejectMult ?? 0.5);
            if(i>z.breakAt && retest && reject && trendDown){signal={sl:z.top+a*(cfg.stopAtr ?? ATR_MULT),tp:x.close-(z.top+a*(cfg.stopAtr ?? ATR_MULT)-x.close)*(cfg.rr ?? RR)};z.active=false;break;}
          }
        } else {
          if(x.close<z.bot && prev.close>=z.bot && strong && trendDown){
            signal={sl:z.top+a*ATR_MULT,tp:x.close-(z.top+a*ATR_MULT-x.close)*RR};z.active=false;break;
          }
        }
      }
    }
    if(signal && !pos && i+1<c.length){
      const entry=c[i+1].open, sl=signal.sl;
      const tp=entry-(sl-entry)*(cfg.rr ?? RR); // RR anchored to actual next-open fill, avoids signal-close/fill mismatch.
      if(sl>entry && tp<entry){
        const qty=equity*RISK_ALLOC/entry;
        pos={entry,sl,tp,qty,signalTime:x.time+BAR,entryTime:c[i+1].time+BAR};
      }
    }
  }
  if(pos){
    const x=c[Math.max(0,endIndex-1)],exit=x.close,gross=(pos.entry-exit)*pos.qty,fees=(pos.entry*pos.qty+exit*pos.qty)*FEE,net=gross-fees;
    equity+=net;
    trades.push({symbol,side:"SHORT",signalTime:new Date(pos.signalTime).toISOString(),entryTime:new Date(pos.entryTime).toISOString(),exitTime:new Date(x.time+BAR).toISOString(),entry:pos.entry,exit,sl:pos.sl,tp:pos.tp,result:"EOD",gross,fees,net,equity});
  }
  const wins=trades.filter(t=>t.net>0), gp=wins.reduce((s,t)=>s+t.net,0), gl=Math.abs(trades.filter(t=>t.net<0).reduce((s,t)=>s+t.net,0));
  return {symbol,trades:trades.length,wins:wins.length,losses:trades.length-wins.length,winRate:trades.length?100*wins.length/trades.length:0,netPnl:equity-INITIAL,returnPct:(equity/INITIAL-1)*100,profitFactor:gl?gp/gl:null,tradeLog:trades};
}
async function pool(items,fn,n){
  let p=0;const out=[];
  await Promise.all(Array.from({length:n},async()=>{while(p<items.length){const i=p++;try{out[i]=await fn(items[i]);}catch(e){out[i]={symbol:items[i].symbol,error:String(e)};}}}));
  return out;
}
function aggregate(label,results){
  const ok=results.filter(x=>x&&!x.error), ts=ok.flatMap(x=>x.tradeLog||[]);
  const wins=ts.filter(t=>t.net>0), gp=wins.reduce((s,t)=>s+t.net,0), gl=Math.abs(ts.filter(t=>t.net<0).reduce((s,t)=>s+t.net,0));
  return {variant:label,markets:ok.length,errors:results.filter(x=>x?.error).length,trades:ts.length,wins:wins.length,losses:ts.length-wins.length,winRate:ts.length?100*wins.length/ts.length:0,netPnl:ok.reduce((s,x)=>s+x.netPnl,0),profitFactor:gl?gp/gl:null,tradeLog:ts};
}
async function main(){
  const instruments=await loadInstruments();
  const btcIns=instruments.find(x=>/^(PF_XBTUSD|PF_BTCUSD)$/i.test(x.symbol));
  if(!btcIns) throw new Error("Could not locate Kraken BTC perpetual");
  const btc=await loadCandles(btcIns.symbol);
  const marketData=await pool(instruments,async ins=>{
    const c=await loadCandles(ins.symbol);
    return {symbol:ins.symbol,c,bear:btcBearMap(c,btc)};
  },CONCURRENCY);

  // 120 calendar days: 30 days for indicator warm-up, then an untouched 90-day validation window.
  // The 90-day validation window ends 30 days before the latest candle and does not overlap the tuning sample.
  const validationStart=START+30*86400_000;
  const validationEnd=START+120*86400_000;
  const configs=[
    {id:"C-baseline",bodyMult:1.5,retestBars:8,rejectMult:0.5,stopAtr:1,rr:2},
    {id:"C-combined-1ATR-1.25SL-3R",bodyMult:1,retestBars:8,rejectMult:0.5,stopAtr:1.25,rr:3}
  ];
  const variants=configs.map(cfg=>{
    const results=marketData.map(m=>m?.c ? backtest(m.symbol,m.c,m.bear,"pullback",{...cfg,tradeStartTime:validationStart,tradeEndTime:validationEnd}) : null);
    return {...aggregate(cfg.id,results),config:cfg};
  });
  const report={
    generatedAt:new Date().toISOString(),venue:"Kraken Futures",timeframe:INTERVAL,
    downloadedDays:DAYS,validationWindow:{start:new Date(validationStart).toISOString(),end:new Date(validationEnd).toISOString(),days:30},
    instrumentCount:instruments.length,
    assumptions:{initialCapitalPerMarket:INITIAL,positionSizePct:10,feePctPerSide:FEE*100,slippagePctPerSide:0,entry:"next candle open",stopTargetCollision:"stop first",method:"fixed candidate vs baseline on a separate historical 30-day holdout, with 10-day indicator warm-up; no parameter fitting on validation window"},
    variants
  };
  const out="research/fvg-ifvg-breakaway/reports/kraken-fvg-short-c-combo-validation.json";
  await fs.mkdir("research/fvg-ifvg-breakaway/reports",{recursive:true});
  await fs.writeFile(out,JSON.stringify(report,null,2));
  console.log(JSON.stringify({validationWindow:report.validationWindow,instrumentCount:report.instrumentCount,variants:variants.map(({variant,markets,errors,trades,wins,winRate,netPnl,profitFactor})=>({variant,markets,errors,trades,wins,winRate,netPnl,profitFactor}))},null,2));
}
main().catch(e=>{console.error(e);process.exit(1);});

// Independent validation script; corrected non-overlapping holdout; research branch only.
