// Public Kraken Futures market-data client. No credentials required.
const CHART_BASE='https://futures.kraken.com/api/charts/v1';
const DERIVATIVES_BASE='https://futures.kraken.com/derivatives/api/v3';
export async function getTradeableSymbols(fetcher=fetch){
  const r=await fetcher(DERIVATIVES_BASE+'/instruments');
  if(!r.ok) throw new Error('Kraken instruments HTTP '+r.status);
  const j=await r.json();
  const rows=j.instruments||j;
  return rows.filter(x=>x && x.symbol && /^PF_/.test(x.symbol) &&
    /USD$/.test(x.symbol) && (x.tradeable===undefined || x.tradeable===true))
    .map(x=>x.symbol).sort();
}
export async function getCandles(symbol,resolution,fromSec,toSec,fetcher=fetch){
  const step=resolution==='1m'?60:resolution==='5m'?300:resolution==='15m'?900:resolution==='1h'?3600:null;
  if(!step) throw new Error('Unsupported resolution '+resolution);
  const all=new Map(); let cursor=fromSec, pages=0;
  while(cursor<=toSec && pages++<200){
    const url=CHART_BASE+'/trade/'+encodeURIComponent(symbol)+'/'+resolution+
      '?from='+cursor+'&to='+toSec;
    const r=await fetcher(url);
    if(!r.ok) throw new Error('Kraken candles HTTP '+r.status+' '+symbol);
    const j=await r.json();
    const rows=j.candles||[];
    if(!rows.length) break;
    let maxTime=cursor;
    for(const x of rows){
      const c={time:Number(x.time),open:Number(x.open),high:Number(x.high),
        low:Number(x.low),close:Number(x.close),volume:Number(x.volume||0)};
      if(Number.isFinite(c.time)&&Number.isFinite(c.close)) all.set(c.time,c);
      maxTime=Math.max(maxTime,Math.floor(Number(x.time)/1000));
    }
    if(!j.more_candles || maxTime<cursor) break;
    cursor=maxTime+step;
  }
  return [...all.values()].sort((a,b)=>a.time-b.time);
}
export function validateCandles(candles,resolution){
  const step=(resolution==='1m'?60:resolution==='5m'?300:resolution==='15m'?900:3600)*1000, gaps=[];
  for(let i=1;i<candles.length;i++){
    const delta=candles[i].time-candles[i-1].time;
    if(delta<=0) throw new Error('Duplicate/out-of-order candle timestamp');
    if(delta>step) gaps.push({from:candles[i-1].time,to:candles[i].time,missingIntervals:Math.round(delta/step)-1});
  }
  return {count:candles.length,gaps};
}
