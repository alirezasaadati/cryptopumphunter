#!/usr/bin/env node
/**
 * Historical replay for the live Price Action engine.
 *
 * Input layout:
 *   DATA_DIR/SYMBOL/15m.csv
 *   DATA_DIR/SYMBOL/1h.csv
 *   DATA_DIR/SYMBOL/4h.csv
 * CSV columns: timestamp,open,high,low,close[,volume]
 * timestamp is candle-open time in milliseconds or ISO-8601.
 *
 * No live services, secrets, Worker bindings, or exchange orders are used.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { analyzePriceAction, PA_CONFIG } from "../../src/price-action-engine.js";

const INTERVAL = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const MODELS = ["market", "pullback_025_atr", "pullback_05_atr", "structure_retest"];
const R_MULTIPLES = [1.5, 2.2, 3];
const ENTRY_TTL_BARS = 4;
const MAX_HOLD_BARS = 96;
const FEE_BPS_PER_SIDE = Number(process.env.FEE_BPS_PER_SIDE ?? 5);
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS ?? 2);

function parseTime(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : NaN;
}
async function loadCsv(file) {
  const raw = await readFile(file, "utf8");
  const [headerLine, ...lines] = raw.trim().split(/\r?\n/);
  const headers = headerLine.split(",").map(x => x.trim().toLowerCase());
  const col = name => headers.indexOf(name);
  for (const key of ["timestamp", "open", "high", "low", "close"]) {
    if (col(key) < 0) throw new Error(`${file}: missing CSV column ${key}`);
  }
  return lines.filter(Boolean).map(line => {
    const cells = line.split(",");
    return {
      time: parseTime(cells[col("timestamp")]),
      open: Number(cells[col("open")]), high: Number(cells[col("high")]),
      low: Number(cells[col("low")]), close: Number(cells[col("close")]),
      volume: col("volume") < 0 ? 0 : Number(cells[col("volume")])
    };
  }).filter(c => [c.time,c.open,c.high,c.low,c.close].every(Number.isFinite) &&
    c.time > 0 && c.low > 0 && c.high >= Math.max(c.open,c.close) &&
    c.low <= Math.min(c.open,c.close)).sort((a,b)=>a.time-b.time);
}
function atr(candles, period=14) {
  if (candles.length < period + 1) return NaN;
  const values = [];
  for (let i=candles.length-period;i<candles.length;i++) {
    const c=candles[i], p=candles[i-1];
    values.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));
  }
  return values.reduce((a,b)=>a+b,0)/values.length;
}
function alignedClosed(candles, interval, closeTime) {
  let lo=0, hi=candles.length;
  while(lo<hi) {
    const mid=(lo+hi)>>1;
    if(candles[mid].time+interval<=closeTime) lo=mid+1; else hi=mid;
  }
  return candles.slice(0,lo);
}
function validPlan(s) {
  return s && ["LONG","SHORT"].includes(s.side) &&
    [s.entry,s.stop].every(Number.isFinite) &&
    (s.side==="LONG" ? s.stop<s.entry : s.stop>s.entry);
}
function entryLimit(signal, model, volatility) {
  const sign = signal.side==="LONG" ? -1 : 1;
  if (model==="market") return null;
  if (model==="pullback_025_atr") return signal.entry + sign*0.25*volatility;
  if (model==="pullback_05_atr") return signal.entry + sign*0.5*volatility;
  if (model==="structure_retest") {
    const level=Number(signal.context?.level);
    return Number.isFinite(level) && level>0 ? level : NaN;
  }
  return null;
}
function executionPrice(price, side, isEntry) {
  // Fees are booked separately; slippage moves the fill against the trader.
  const direction = side==="LONG" ? 1 : -1;
  return price*(1+(isEntry?direction:-direction)*SLIPPAGE_BPS/10_000);
}
function simulate(signal, candles, signalIndex, model, volatility) {
  const side=signal.side, sign=side==="LONG"?1:-1;
  const stop=Number(signal.stop), limit=entryLimit(signal,model,volatility);
  let fill=null, fillIndex=-1;
  const lastEntry=Math.min(candles.length-1,signalIndex+ENTRY_TTL_BARS);
  for(let i=signalIndex+1;i<=lastEntry;i++) {
    const c=candles[i];
    if(model==="market") { fill=executionPrice(c.open,side,true); fillIndex=i; break; }
    const touched=side==="LONG" ? c.low<=limit : c.high>=limit;
    if(touched) { fill=executionPrice(limit,side,true); fillIndex=i; break; }
  }
  if(model==="structure_retest" && !Number.isFinite(limit))
    return {model,side,outcome:"not_applicable",signalEntry:signal.entry,stop};
  if(fill===null) return {model,side,outcome:"not_filled",signalEntry:signal.entry,stop};
  const risk=sign*(fill-stop);
  if(!(risk>0)) return {model,side,outcome:"invalid_risk",fill,stop};
  const targets=R_MULTIPLES.map(r=>fill+sign*risk*r);
  let outcome="open", exit=NaN, exitIndex=-1, exitR=NaN;
  const end=Math.min(candles.length-1,fillIndex+MAX_HOLD_BARS);
  for(let i=fillIndex;i<=end;i++) {
    const c=candles[i];
    // Conservative intrabar policy: if SL and a target are both touched, count SL.
    const stopHit=side==="LONG"?c.low<=stop:c.high>=stop;
    if(stopHit) { outcome="stop"; exit=executionPrice(stop,side,false); exitIndex=i; break; }
    const targetHit=targets.findIndex(t=>side==="LONG"?c.high>=t:c.low<=t);
    if(targetHit>=0) { outcome="tp"+(targetHit+1); exit=executionPrice(targets[targetHit],side,false); exitIndex=i; break; }
  }
  if(outcome==="open") {
    outcome="time_exit"; exit=executionPrice(candles[end].close,side,false); exitIndex=end;
  }
  const grossR=sign*(exit-fill)/risk;
  const feesR=(2*FEE_BPS_PER_SIDE/10_000*fill)/risk;
  exitR=grossR-feesR;
  return {model,side,outcome,signalEntry:signal.entry,fill,stop,target1:targets[0],
    barsToFill:fillIndex-signalIndex,barsHeld:exitIndex-fillIndex,maeR:measureMae(candles,fillIndex,exitIndex,fill,risk,side),
    barsInLoss:measureBarsInLoss(candles,fillIndex,exitIndex,fill,side),netR:exitR};
}
function measureMae(candles,start,end,entry,risk,side) {
  let adverse=0;
  for(let i=start;i<=end;i++) {
    const excursion=side==="LONG"?entry-candles[i].low:candles[i].high-entry;
    adverse=Math.max(adverse,excursion/risk);
  }
  return adverse;
}
function measureBarsInLoss(candles,start,end,entry,side) {
  let count=0;
  for(let i=start;i<=end;i++) {
    if(side==="LONG" ? candles[i].close<entry : candles[i].close>entry) count++;
  }
  return count;
}
function summarize(rows) {
  const eligible=rows.filter(x=>x.outcome!=="not_applicable");
  const filled=eligible.filter(x=>Number.isFinite(x.netR));
  const n=filled.length, wins=filled.filter(x=>x.netR>0), losses=filled.filter(x=>x.netR<=0);
  const grossWin=wins.reduce((s,x)=>s+x.netR,0);
  const grossLoss=-losses.reduce((s,x)=>s+x.netR,0);
  return {
    signals:eligible.length, trades:n,
    fillRate:eligible.length?filled.length/eligible.length:0,
    notFilled:eligible.filter(x=>x.outcome==="not_filled").length,
    notApplicable:rows.length-eligible.length,
    winRate:n?wins.length/n:0,
    stopRate:n?filled.filter(x=>x.outcome==="stop").length/n:0,
    expectancyR:n?filled.reduce((s,x)=>s+x.netR,0)/n:0,
    profitFactor:grossLoss?grossWin/grossLoss:null,
    meanMaeR:n?filled.reduce((s,x)=>s+x.maeR,0)/n:0,
    meanBarsHeld:n?filled.reduce((s,x)=>s+x.barsHeld,0)/n:0,
    meanBarsInLoss:n?filled.reduce((s,x)=>s+x.barsInLoss,0)/n:0
  };
}
function csv(rows) {
  if(!rows.length) return "";
  const keys=[...new Set(rows.flatMap(Object.keys))];
  const quote=v=>{const s=String(v??"");return /[",\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;};
  return [keys.join(","),...rows.map(r=>keys.map(k=>quote(r[k])).join(","))].join("\n")+"\n";
}
async function main() {
  const dataDir=process.argv[2];
  if(!dataDir) throw new Error("Usage: node research/price-action-entry/backtest.mjs <data-dir> [output-dir]");
  const outDir=process.argv[3] || path.join(dataDir,"results");
  const symbols=(await readdir(dataDir,{withFileTypes:true})).filter(x=>x.isDirectory() && x.name!=="results");
  const all=[];
  for(const item of symbols) {
    const dir=path.join(dataDir,item.name);
    try {
      const [m15,m15Signal,h1,h4]=await Promise.all([
        loadCsv(path.join(dir,"15m.csv")),
        loadCsv(path.join(dir,"15m-signal.csv")),
        loadCsv(path.join(dir,"1h.csv")),
        loadCsv(path.join(dir,"4h.csv"))
      ]);
      if(!m15.length || !m15Signal.length || !h1.length || !h4.length)
        throw new Error("Historical candle files are empty; refusing to emit a zero-trade backtest");
      if(m15.length!==m15Signal.length || m15.some((x,j)=>x.time!==m15Signal[j].time))
        throw new Error("15m market and mark-price candles must have identical timestamps");
      const seenSetupKeys=new Set();
      for(let i=PA_CONFIG.MIN_CANDLES_15M-1;i<m15Signal.length-1;i++) {
        const trigger=m15Signal[i], closeTime=trigger.time+INTERVAL["15m"];
        const oneHour=alignedClosed(h1,INTERVAL["1h"],closeTime);
        const fourHour=alignedClosed(h4,INTERVAL["4h"],closeTime);
        if(oneHour.length<PA_CONFIG.MIN_CANDLES_1H||fourHour.length<PA_CONFIG.MIN_CANDLES_4H) continue;
        const recent15=m15Signal.slice(0,i+1);
        const livePrice=trigger.close;
        const result=analyzePriceAction({symbol:item.name,oneHour,fourHour,fifteenMin:recent15,livePrice});
        for(const signal of result.signals||[]) {
          if(!validPlan(signal)) continue;
          const key=[signal.strategyId,signal.side,signal.setupTime].join("|");
          if(seenSetupKeys.has(key)) continue;
          seenSetupKeys.add(key);
          const volatility=atr(recent15);
          if(!Number.isFinite(volatility)||volatility<=0) continue;
          for(const model of MODELS) {
            const trade=simulate(signal,m15,i,model,volatility);
            all.push({symbol:item.name,strategyId:signal.strategyId,signalTime:closeTime, ...trade});
          }
        }
      }
      console.log(`${item.name}: ${m15.length} market 15m + mark 15m / ${h1.length} mark 1h / ${h4.length} mark 4h candles`);
    } catch(error) {
      console.error(`${item.name}: ${error.message}`);
    }
  }
  if(!all.length) throw new Error("No valid Price Action signals were replayed. Check candle coverage, engine warm-up and signal schema before interpreting results.");
  await import("node:fs/promises").then(fs=>fs.mkdir(outDir,{recursive:true}));
  const details=all.filter(x=>x.outcome!=="invalid_risk");
  const summary=[];
  for(const model of MODELS) {
    for(const side of ["LONG","SHORT"]) {
      const rows=all.filter(x=>x.model===model&&x.side===side);
      summary.push({model,side,...summarize(rows)});
    }
  }
  const fs=await import("node:fs/promises");
  await fs.writeFile(path.join(outDir,"trades.csv"),csv(details));
  await fs.writeFile(path.join(outDir,"summary.csv"),csv(summary));
  await fs.writeFile(path.join(outDir,"run-info.json"),JSON.stringify({
    generatedAt:new Date().toISOString(),symbols: symbols.map(x=>x.name),
    models:MODELS,entryTtlBars:ENTRY_TTL_BARS,maxHoldBars:MAX_HOLD_BARS,
    feeBpsPerSide:FEE_BPS_PER_SIDE,slippageBps:SLIPPAGE_BPS,
    note:"Signals are evaluated only on closed candles. Same-candle stop/target ambiguity is resolved conservatively in favor of the stop."
  },null,2));
  console.log(`Wrote ${details.length} trade rows and ${summary.length} summary rows to ${outDir}`);
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
