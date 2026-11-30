import { mkdir, writeFile } from "node:fs/promises";
import { runXautOrderBlockBacktest } from "./xaut-orderblock-engine.mjs";

const BASE = "https://futures.kraken.com";
const HOUR = 3_600_000, M15 = 900_000, DAY = 86_400_000;
const DAYS = Math.max(90, Math.min(365, Number(process.env.CRYPTO_DAYS || 180)));
const MAX_SYMBOLS = Math.max(3, Math.min(15, Number(process.env.CRYPTO_MAX_SYMBOLS || 8)));
const FEE = Number(process.env.CRYPTO_FEE || 0.0005);
const SLIPPAGE = Number(process.env.CRYPTO_SLIPPAGE || 0.0002);
const WARMUP_DAYS = 45;

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(45_000) });
  const body = await response.text();
  if (!response.ok) throw new Error("Kraken HTTP " + response.status + ": " + body.slice(0, 300));
  const json = JSON.parse(body);
  if (json.result === "error" || json.error) throw new Error("Kraken API error: " + JSON.stringify(json.error || json.errors));
  return json;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getVolumeUsd(x) {
  const vol = Number(x.volume24h ?? x.volume ?? x.vol24h);
  const px = Number(x.last ?? x.lastPrice ?? x.markPrice ?? x.indexPrice);
  return Number.isFinite(vol) && Number.isFinite(px) && vol > 0 && px > 0 ? vol * px : 0;
}
async function getUniverse() {
  const [data, tickerData] = await Promise.all([
    getJson(BASE + "/derivatives/api/v3/instruments"),
    getJson(BASE + "/derivatives/api/v3/tickers"),
  ]);
  const instruments = data.instruments || data.result?.instruments || [];
  const tickers = tickerData.tickers || tickerData.result?.tickers || [];
  const tickerBySymbol = new Map(tickers.map(x => [x.symbol, x]));
  const candidates = instruments.filter(x =>
    /^PF_[A-Z0-9]+USD$/.test(String(x.symbol || "")) &&
    String(x.quote || "").toUpperCase() === "USD" &&
    x.tradeable !== false &&
    !/(USDT|USDC|DAI|XAUT|XBT|BTC|ETH)USD$/.test(String(x.symbol || "").replace(/^PF_/, ""))
  ).map(x => {
    const ticker = tickerBySymbol.get(x.symbol) || {};
    return { symbol: x.symbol, volumeUsd24h: getVolumeUsd(ticker),
      underlying: x.underlying || x.base, type: x.type };
  });
  if (!candidates.length || candidates.every(x => !x.volumeUsd24h)) {
    throw new Error("Could not rank Kraken USD perpetuals by 24h ticker volume. Ticker fields observed: " +
      Object.keys(tickers[0] || {}).join(", "));
  }
  candidates.sort((a, b) => b.volumeUsd24h - a.volumeUsd24h);
  const btcInstrument = instruments.find(x => x.symbol === "PF_XBTUSD" && x.tradeable !== false);
  if (!btcInstrument) throw new Error("Kraken Futures PF_XBTUSD is missing or not tradeable.");
  const btcTicker = tickerBySymbol.get("PF_XBTUSD") || {};
  const btc = { symbol: btcInstrument.symbol, volumeUsd24h: getVolumeUsd(btcTicker),
    underlying: btcInstrument.underlying || btcInstrument.base, type: btcInstrument.type };
  return [btc, ...candidates.filter(x => x.symbol !== "PF_XBTUSD").slice(0, MAX_SYMBOLS - 1)];
}
async function fetchCandles(symbol, resolution, interval, fromMs, toMs) {
  const rows = [], chunkMs = interval * 1400;
  for (let start = fromMs; start < toMs; start += chunkMs) {
    const end = Math.min(toMs, start + chunkMs);
    const url = new URL(BASE + "/api/charts/v1/trade/" + symbol + "/" + resolution);
    url.searchParams.set("from", String(Math.floor(start / 1000)));
    url.searchParams.set("to", String(Math.floor(end / 1000)));
    url.searchParams.set("count", "1500");
    const response = await getJson(url);
    rows.push(...(response.candles || []));
    await sleep(120);
  }
  const map = new Map();
  for (const raw of rows) {
    const candle = { time: Number(raw.time), open: Number(raw.open), high: Number(raw.high),
      low: Number(raw.low), close: Number(raw.close), volume: Number(raw.volume) };
    if (Object.values(candle).every(Number.isFinite) && candle.time + interval <= Date.now()) map.set(candle.time, candle);
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}
function summarize(list) {
  const wins = list.filter(t => t.netR > 0), losses = list.filter(t => t.netR < 0);
  const grossWin = wins.reduce((s,t)=>s+t.netR,0), grossLoss = Math.abs(losses.reduce((s,t)=>s+t.netR,0));
  let equity=0, peak=0, maxDrawdownR=0;
  for (const t of [...list].sort((a,b)=>a.entryTime-b.entryTime)) {
    equity += t.netR; peak=Math.max(peak,equity); maxDrawdownR=Math.max(maxDrawdownR,peak-equity);
  }
  return { trades:list.length, wins:wins.length, losses:losses.length,
    winRatePct:list.length ? wins.length/list.length*100 : 0,
    netR:list.reduce((s,t)=>s+t.netR,0),
    expectancyR:list.length ? list.reduce((s,t)=>s+t.netR,0)/list.length : 0,
    profitFactor:grossLoss ? grossWin/grossLoss : grossWin ? null : 0, maxDrawdownR };
}
const now=Date.now(), cutoff=now-DAYS*DAY, fetchFrom=cutoff-WARMUP_DAYS*DAY;
const splitAt=cutoff+Math.floor(DAYS*2/3)*DAY;
const universe=await getUniverse();
console.log("Selected Kraken Futures USD perpetuals by current 24h notional volume:");
console.log(universe.map(x=>x.symbol+" (~$"+Math.round(x.volumeUsd24h).toLocaleString()+" 24h notional)").join("\n"));
const perSymbol=[], allTrades=[], failures=[];
for (const contract of universe) {
  const symbol=contract.symbol;
  try {
    console.log("\nDownloading "+symbol+"...");
    const [h1,m15]=await Promise.all([
      fetchCandles(symbol,"1h",HOUR,fetchFrom,now),
      fetchCandles(symbol,"15m",M15,fetchFrom,now),
    ]);
    if(h1.length<200 || m15.length<500) throw new Error("Insufficient history: 1h="+h1.length+", 15m="+m15.length);
    const run=runXautOrderBlockBacktest(h1,m15,{feePerSide:FEE,slippagePerSide:SLIPPAGE,symbol});
    const trades=run.trades.filter(t=>t.entryTime>=cutoff && t.entryTime<now).map(t=>({...t,symbol}));
    const train=trades.filter(t=>t.entryTime<splitAt), holdout=trades.filter(t=>t.entryTime>=splitAt);
    const row={symbol,volumeUsd24h:contract.volumeUsd24h,candles:{h1:h1.length,m15:m15.length},
      detectedOrderBlocks:run.orderBlocks,usedOrderBlocks:run.usedOrderBlocks,
      combined:summarize(trades),long:summarize(trades.filter(t=>t.side==="LONG")),
      short:summarize(trades.filter(t=>t.side==="SHORT")),
      train:summarize(train),holdout:summarize(holdout),
      holdoutLong:summarize(holdout.filter(t=>t.side==="LONG")),
      holdoutShort:summarize(holdout.filter(t=>t.side==="SHORT"))};
    perSymbol.push(row); allTrades.push(...trades);
    console.log(symbol+": trades="+row.combined.trades+", netR="+row.combined.netR.toFixed(3)+", PF="+(row.combined.profitFactor??"∞")+
      ", holdout="+row.holdout.trades+" / "+row.holdout.netR.toFixed(3)+"R");
  } catch(e) { failures.push({symbol,error:String(e)}); console.log("FAILED "+symbol+": "+String(e)); }
}
const sorted=[...allTrades].sort((a,b)=>a.entryTime-b.entryTime);
const report={source:"Kraken Futures historical trade candles",universeMethod:"PF_ USD-settled tradeable contracts, current 24h notional volume ranking; PF_XBTUSD always included",
  survivorshipBiasWarning:"Universe is selected using current 24h volume, not historical point-in-time rankings. Results are exploratory and may have survivorship/selection bias.",
  period:{from:new Date(cutoff).toISOString(),to:new Date(now).toISOString()},
  walkForward:{trainFrom:new Date(cutoff).toISOString(),trainTo:new Date(splitAt).toISOString(),
    holdoutFrom:new Date(splitAt).toISOString(),holdoutTo:new Date(now).toISOString()},
  settings:{timeframes:["1h","15m"],minimumOrderBlockScore:65,displacementAtr:1.2,target1R:1.5,target2R:2.5,
    target1ScaleOutPct:50,maxHoldHours:24,riskPerTradePct:0.5,feePerSide:FEE,slippagePerSide:SLIPPAGE,
    fundingModeled:false,liveTradingEnabled:false},
  universe,perSymbol,pooled:{all:summarize(sorted),long:summarize(sorted.filter(t=>t.side==="LONG")),
    short:summarize(sorted.filter(t=>t.side==="SHORT")),
    train:summarize(sorted.filter(t=>t.entryTime<splitAt)),
    holdout:summarize(sorted.filter(t=>t.entryTime>=splitAt)),
    holdoutLong:summarize(sorted.filter(t=>t.entryTime>=splitAt&&t.side==="LONG")),
    holdoutShort:summarize(sorted.filter(t=>t.entryTime>=splitAt&&t.side==="SHORT"))},
  failures,trades:sorted};
await mkdir("artifacts",{recursive:true});
await writeFile("artifacts/crypto-universe-report.json",JSON.stringify(report,null,2));
const headers=["symbol","side","signalTime","entryTime","entry","stop","target1","target2","score","exitTime","exitPrice","exitReason","target1Hit","target2Hit","netR"];
const q=v=>{const s=v==null?"":String(v);return /[",\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;};
await writeFile("artifacts/crypto-universe-trades.csv",[headers.join(","),...sorted.map(t=>headers.map(k=>q(t[k])).join(","))].join("\n")+"\n");
const n=x=>Number(x).toFixed(3), pf=x=>x==null?"∞":n(x);
const md=["# Kraken Futures Crypto Universe — Order Block backtest","",
"Period: "+report.period.from+" → "+report.period.to,
"Train: "+report.walkForward.trainFrom+" → "+report.walkForward.trainTo,
"Holdout: "+report.walkForward.holdoutFrom+" → "+report.walkForward.holdoutTo,"",
"## Pooled results",
"| Group | Trades | Win rate | Net R | Expectancy R | PF | Max DD R |",
"|---|---:|---:|---:|---:|---:|---:|",
...["all","long","short","train","holdout","holdoutLong","holdoutShort"].map(k=>{const x=report.pooled[k];return "| "+k+" | "+x.trades+" | "+n(x.winRatePct)+"% | "+n(x.netR)+" | "+n(x.expectancyR)+" | "+pf(x.profitFactor)+" | "+n(x.maxDrawdownR)+" |";}),"",
"## Per-contract results",
"| Contract | Trades | Long net R | Short net R | Total net R | PF | Holdout trades | Holdout net R | Holdout PF |",
"|---|---:|---:|---:|---:|---:|---:|---:|---:|",
...perSymbol.map(x=>"| "+x.symbol+" | "+x.combined.trades+" | "+n(x.long.netR)+" | "+n(x.short.netR)+" | "+n(x.combined.netR)+" | "+pf(x.combined.profitFactor)+" | "+x.holdout.trades+" | "+n(x.holdout.netR)+" | "+pf(x.holdout.profitFactor)+" |"),"",
"## Universe","Selected by current 24h notional volume, with PF_XBTUSD forced into the sample:",
...universe.map(x=>"- "+x.symbol+" (approx. $"+Math.round(x.volumeUsd24h).toLocaleString()+" 24h notional)"),"",
"## Limitations","Current-volume universe selection creates survivorship/selection bias. Funding, liquidation, and account-specific margin are not modeled. Pooled R is a research aggregation, not a simultaneous portfolio equity curve. Fees and slippage are included. No live orders are sent.",
"","Failures: "+(failures.length?JSON.stringify(failures):"none")];
await writeFile("artifacts/crypto-universe-report.md",md.join("\n"));
console.log("\n"+md.join("\n"));

// Multi-asset Kraken Futures research runner.

// Refresh Kraken ticker-volume universe selection.
