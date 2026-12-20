// Builds strictly point-in-time 1H/4H context from CLOSED 5m candles.
// Every contextByBar[i] uses only bars5m[0..i], with all aggregated higher-TF
// candles required to have closed by bars5m[i].time + 5 minutes.
import { describeStructure, findSwings } from "../src/price-action-engine.js";

const FIVE_MIN=5*60_000;
const ONE_HOUR=60*60_000;
const FOUR_HOURS=4*60*60_000;

function aggregateClosed(bars, intervalMs, asOf) {
  const groups=new Map();
  for (const bar of bars) {
    const end=Number(bar.time)+FIVE_MIN;
    if (end>asOf) continue;
    const bucket=Math.floor(Number(bar.time)/intervalMs)*intervalMs;
    if (bucket+intervalMs>asOf) continue;
    if (!groups.has(bucket)) groups.set(bucket,[]);
    groups.get(bucket).push(bar);
  }
  const expected=intervalMs/FIVE_MIN;
  return [...groups.entries()].sort((a,b)=>a[0]-b[0]).flatMap(([time,rows])=>{
    rows.sort((a,b)=>a.time-b.time);
    if (rows.length!==expected) return [];
    for(let i=1;i<rows.length;i++) if(rows[i].time-rows[i-1].time!==FIVE_MIN) return [];
    return [{
      time,open:Number(rows[0].open),
      high:Math.max(...rows.map(x=>Number(x.high))),
      low:Math.min(...rows.map(x=>Number(x.low))),
      close:Number(rows.at(-1).close),
      volume:rows.reduce((sum,x)=>sum+Number(x.volume||0),0)
    }];
  });
}

export function buildPredictiveDataset(symbol,bars5m) {
  if(!Array.isArray(bars5m)) throw new TypeError("bars5m must be an array");
  const contextByBar=new Array(bars5m.length);
  let hourKey=null,fourHourKey=null,oneHour=[],fourHour=[];
  let oneHourStructure="NEUTRAL",fourHourStructure="NEUTRAL",support=null,resistance=null;
  for(let i=0;i<bars5m.length;i++) {
    const asOf=Number(bars5m[i].time)+FIVE_MIN;
    const nextHourKey=Math.floor(asOf/ONE_HOUR);
    const nextFourHourKey=Math.floor(asOf/FOUR_HOURS);
    if(nextHourKey!==hourKey) {
      hourKey=nextHourKey;
      oneHour=aggregateClosed(bars5m.slice(0,i+1),ONE_HOUR,asOf);
      oneHourStructure=oneHour.length>=40?describeStructure(oneHour).direction:"NEUTRAL";
      const swings=findSwings(oneHour);
      support=swings.lows.at(-1)?.price??null;
      resistance=swings.highs.at(-1)?.price??null;
    }
    if(nextFourHourKey!==fourHourKey) {
      fourHourKey=nextFourHourKey;
      fourHour=aggregateClosed(bars5m.slice(0,i+1),FOUR_HOURS,asOf);
      fourHourStructure=fourHour.length>=30?describeStructure(fourHour).direction:"NEUTRAL";
    }
    contextByBar[i]={
      oneHourStructure,fourHourStructure,support,resistance,
      asOf,oneHourBars:oneHour.length,fourHourBars:fourHour.length
    };
  }
  return {symbol,bars5m,contextByBar};
}
