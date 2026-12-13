import fs from "node:fs/promises";

const BASE = "https://openapi.lbank.com";
const NOW = Date.now();
const FROM = NOW - 30 * 24 * 60 * 60 * 1000;
const TF_MS = 15 * 60 * 1000;
const FOUR_H_MS = 4 * 60 * 60 * 1000;
const LIMIT = 1000;
const PIVOT = 2;
const RR = 2;

async function post(path, body) {
  const response = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "ex-timestamp": (BigInt(Date.now()) * 1_000_000n).toString()
    },
    body: JSON.stringify({ category: "linear", ...body })
  });
  const payload = await response.json();
  if (!response.ok || Number(payload?.code) !== 200) {
    throw new Error(`LBank ${path} failed: HTTP ${response.status}; code=${payload?.code}; ${payload?.message || ""}`);
  }
  return payload?.data;
}

function normalizeTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return n < 1e12 ? n * 1000 : n;
}

async function getTopSymbols() {
  const [tickerData, symbolData] = await Promise.all([
    post("/api/v3/market/tickers-full", {}),
    post("/api/v3/market/symbols", {})
  ]);
  const tickers = tickerData?.list || [];
  const contracts = symbolData?.list || [];
  const active = new Set(contracts.filter(x =>
    String(x.category || "linear").toLowerCase() === "linear" &&
    Number(x.state) === 1 &&
    String(x.status || "online").toLowerCase() === "online"
  ).map(x => String(x.symbol || "").toUpperCase()));
  const bases = new Set(("BTC ETH SOL ANT APRO ZEC EDEN KORU BNB XRP DOGE ADA AVAX SUI LINK TRX TON XLM DOT LTC BCH HYPE PEPE SHIB UNI AAVE ETC FIL NEAR ATOM ICP ARB OP INJ SEI TIA FET RENDER RNDR TAO WIF BONK FLOKI CRO XMR DASH XTZ EOS ALGO VET HBAR QNT MKR COMP SNX CRV LDO PENDLE ENA ONDO JUP PYTH WLD STRK ZRO EIGEN APT MNT POL MATIC GRT SAND MANA AXS GALA IMX CHZ ENJ CAKE DYDX GMX RUNE THETA KAVA KSM EGLD FLOW ROSE MINA ZIL IOTA NEO QTUM ONE CELO BAT ZRX YFI SUSHI 1INCH MASK CFX BLUR APE GMT MAGIC ARKM NOT TURBO POPCAT MEW BOME JTO ORDI SATS RATS CORE STX KAS USUAL MORPHO LQTY COW ENS SAFE PAXG XAUT").split(" "));
  const contractBySymbol = new Map(contracts.map(x => [String(x.symbol || "").toUpperCase(), x]));
  const rows = tickers.map(x => ({
    symbol: String(x.s ?? x.symbol ?? "").toUpperCase(),
    turnover: Number(x.u ?? x.turnover24 ?? x.turnover)
  })).filter(x =>
    /^[A-Z0-9]+USDT$/.test(x.symbol) &&
    active.has(x.symbol) &&
    bases.has(String(contractBySymbol.get(x.symbol)?.baseCoin || x.symbol.replace(/USDT$/, "")).toUpperCase()) &&
    Number.isFinite(x.turnover) && x.turnover > 0
  ).sort((a, b) => b.turnover - a.turnover);
  if (rows.length < 10) throw new Error("Fewer than 10 active USDT crypto perpetuals matched the crypto-only allowlist.");
  return rows.slice(0, 10);
}

async function getCandles(symbol) {
  const rows = [];
  let startTime = Math.floor(NOW / TF_MS) * TF_MS;
  let previousOldest = Infinity;
  for (let page = 0; page < 5; page++) {
    const data = await post("/api/v3/market/kline", {
      symbol, interval: "15m", limit: LIMIT, type: "mark", startTime
    });
    const batch = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
    if (!batch.length) {
      console.log(`${symbol}: page ${page + 1} empty at startTime=${startTime}`);
      break;
    }
    rows.push(...batch);
    const times = batch.map(r => normalizeTime(r.timestamp ?? r.time ?? r.t)).filter(Number.isFinite);
    if (!times.length) break;
    const oldest = Math.min(...times);
    const newest = Math.max(...times);
    console.log(`${symbol}: page ${page + 1} rows=${batch.length}, range=${new Date(oldest).toISOString()}..${new Date(newest).toISOString()}`);
    if (oldest >= previousOldest || oldest <= FROM) break;
    previousOldest = oldest;
    startTime = oldest - TF_MS;
    if (batch.length < LIMIT) break;
  }

  const normalized = rows.map(r => ({
    time: normalizeTime(r.timestamp ?? r.time ?? r.t),
    open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close)
  })).filter(c =>
    Number.isFinite(c.time) && Number.isFinite(c.open) && Number.isFinite(c.high) &&
    Number.isFinite(c.low) && Number.isFinite(c.close) &&
    c.time >= FROM && c.time + TF_MS <= NOW &&
    c.open > 0 && c.low > 0 && c.high >= c.low &&
    c.open >= c.low && c.open <= c.high &&
    c.close >= c.low && c.close <= c.high
  );
  const unique = [...new Map(normalized.map(c => [c.time, c])).values()].sort((a,b) => a.time-b.time);
  const expected = Math.floor((NOW - FROM) / TF_MS);
  console.log(`${symbol}: ${unique.length} closed 15m candles (expected approx ${expected})`);
  return unique;
}

function aggregate4h(candles) {
  const groups = new Map();
  for (const c of candles) {
    const start = Math.floor(c.time / FOUR_H_MS) * FOUR_H_MS;
    if (!groups.has(start)) groups.set(start, []);
    groups.get(start).push(c);
  }
  const result = [];
  for (const [time, bars] of [...groups.entries()].sort((a,b)=>a[0]-b[0])) {
    bars.sort((a,b)=>a.time-b.time);
    if (bars.length !== 16 || bars[0].time !== time || bars[15].time !== time + 15*TF_MS) continue;
    let contiguous = true;
    for (let i=1;i<bars.length;i++) if (bars[i].time !== bars[i-1].time + TF_MS) contiguous = false;
    if (!contiguous || time + FOUR_H_MS > NOW) continue;
    result.push({
      time, closeTime: time + FOUR_H_MS,
      open: bars[0].open, high: Math.max(...bars.map(x=>x.high)),
      low: Math.min(...bars.map(x=>x.low)), close: bars[15].close
    });
  }
  return result;
}

function pivotHigh(candles, index) {
  if (index < PIVOT || index + PIVOT >= candles.length) return false;
  for (let j=index-PIVOT;j<=index+PIVOT;j++) {
    if (j !== index && candles[j].high >= candles[index].high) return false;
  }
  return true;
}
function pivotLow(candles, index) {
  if (index < PIVOT || index + PIVOT >= candles.length) return false;
  for (let j=index-PIVOT;j<=index+PIVOT;j++) {
    if (j !== index && candles[j].low <= candles[index].low) return false;
  }
  return true;
}
function lastConfirmedPivot(candles, beforeIndex, type, lowerBound) {
  for (let k=beforeIndex-PIVOT;k>=Math.max(PIVOT,lowerBound);k--) {
    if (type==="high" ? pivotHigh(candles,k) : pivotLow(candles,k)) return type==="high" ? candles[k].high : candles[k].low;
  }
  return null;
}

function evaluateSetup(candles, sweepIndex, endIndex, side, reference, symbol, h4) {
  const sweep = candles[sweepIndex];
  const structure = lastConfirmedPivot(candles, sweepIndex, side==="LONG"?"high":"low", 0);
  if (structure === null) return null;

  let chochIndex = -1;
  for (let i=sweepIndex+1;i<=endIndex;i++) {
    if (side==="LONG" ? candles[i].close>structure : candles[i].close<structure) {
      chochIndex=i; break;
    }
  }
  if (chochIndex<0) return null;

  let fvg = null;
  for (let i=Math.max(chochIndex,sweepIndex+2);i<=endIndex;i++) {
    const first=candles[i-2], third=candles[i];
    if (side==="LONG" && third.low>first.high) {
      fvg={low:first.high,high:third.low,createdIndex:i}; break;
    }
    if (side==="SHORT" && third.high<first.low) {
      fvg={low:third.high,high:first.low,createdIndex:i}; break;
    }
  }
  if (!fvg) return null;
  const entry=(fvg.low+fvg.high)/2;
  if (side==="LONG" ? !(entry<reference) : !(entry>reference)) return null;
  const stop=side==="LONG"?sweep.low:sweep.high;
  const risk=side==="LONG"?entry-stop:stop-entry;
  if (!(risk>0)) return null;
  const target=side==="LONG"?entry+RR*risk:entry-RR*risk;

  for (let i=fvg.createdIndex+1;i<=endIndex;i++) {
    const c=candles[i];
    const touched=c.low<=fvg.high && c.high>=fvg.low;
    if (!touched) continue;
    // Enter at the 50% FVG level; only count the retest if the market reaches that exact price.
    if (side==="LONG" ? c.low>entry : c.high<entry) continue;
    const entryIndex=i;
    let outcome="OPEN", exit=null, exitTime=null, exitIndex=null;
    for (let j=i;j<=endIndex;j++) {
      const bar=candles[j];
      const stopHit=side==="LONG"?bar.low<=stop:bar.high>=stop;
      const targetHit=side==="LONG"?bar.high>=target:bar.low<=target;
      if (stopHit) { outcome="LOSS"; exit=stop; exitTime=bar.time; exitIndex=j; break; }
      if (targetHit) { outcome="WIN"; exit=target; exitTime=bar.time; exitIndex=j; break; }
    }
    return {
      symbol, side, h4_open_time_utc:new Date(h4.time).toISOString(),
      h4_close_time_utc:new Date(h4.closeTime).toISOString(),
      h4_open:h4.open, h4_close:h4.close, reference_level:reference,
      sweep_time_utc:new Date(sweep.time).toISOString(),
      sweep_extreme:side==="LONG"?sweep.low:sweep.high,
      choch_time_utc:new Date(candles[chochIndex].time).toISOString(),
      fvg_low:fvg.low, fvg_high:fvg.high, fvg_created_time_utc:new Date(candles[fvg.createdIndex].time).toISOString(),
      entry_time_utc:new Date(candles[entryIndex].time).toISOString(),
      entry, stop, target, rr:RR, outcome, exit, exit_time_utc:exitTime?new Date(exitTime).toISOString():"",
      pnl_r:outcome==="WIN"?RR:outcome==="LOSS"?-1:0,
      bars_to_entry:entryIndex-sweepIndex, bars_to_exit:exitIndex===null?null:exitIndex-entryIndex
    };
  }
  return null;
}

function simulate(symbol,candles) {
  const h4=aggregate4h(candles);
  const trades=[];
  for (let h=0;h<h4.length-1;h++) {
    const anchor=h4[h];
    const next=h4[h+1];
    if (next.time!==anchor.closeTime) continue;
    const side=anchor.close>anchor.open?"LONG":anchor.close<anchor.open?"SHORT":null;
    if (!side) continue;
    const reference=side==="LONG"?anchor.open:anchor.close;
    const startIndex=candles.findIndex(c=>c.time>=anchor.closeTime);
    const endIndex=candles.findIndex(c=>c.time>=next.closeTime);
    const end=endIndex<0?candles.length-1:endIndex-1;
    if (startIndex<0 || end<=startIndex) continue;
    let i=startIndex;
    while(i<=end) {
      const c=candles[i];
      const swept=side==="LONG"?(c.low<reference && c.close>reference):(c.high>reference && c.close<reference);
      if (!swept) { i++; continue; }
      const trade=evaluateSetup(candles,i,end,side,reference,symbol,anchor);
      if (trade) {
        trades.push(trade);
        const entryTime=Date.parse(trade.entry_time_utc);
        const entryIndex=candles.findIndex(x=>x.time===entryTime);
        i=Math.max(i+1,entryIndex+1);
      } else i++;
    }
  }
  return trades;
}

function summary(trades) {
  const wins=trades.filter(t=>t.outcome==="WIN").length;
  const losses=trades.filter(t=>t.outcome==="LOSS").length;
  const open=trades.length-wins-losses;
  const closed=wins+losses;
  const grossWin=trades.filter(t=>t.outcome==="WIN").reduce((s,t)=>s+t.pnl_r,0);
  const grossLoss=Math.abs(trades.filter(t=>t.outcome==="LOSS").reduce((s,t)=>s+t.pnl_r,0));
  const net=trades.reduce((s,t)=>s+t.pnl_r,0);
  return {
    trades_total:trades.length,wins,losses,open,
    win_rate_closed_pct:closed?Number((wins/closed*100).toFixed(2)):null,
    total_realized_R:Number(net.toFixed(2)),
    average_R_per_trade:closed?Number((net/closed).toFixed(3)):null,
    profit_factor:grossLoss?Number((grossWin/grossLoss).toFixed(3)):grossWin?null:0
  };
}

const symbols=await getTopSymbols();
const trades=[];
const errors=[];
const coverage=[];
for(const item of symbols) {
  try {
    const candles=await getCandles(item.symbol);
    const h4=aggregate4h(candles);
    coverage.push({symbol:item.symbol,candles15m:candles.length,candles4h:h4.length});
    trades.push(...simulate(item.symbol,candles));
  } catch(error) {
    errors.push({symbol:item.symbol,error:String(error?.message||error)});
  }
}
const bySymbol=Object.fromEntries(symbols.map(s=>[s.symbol,summary(trades.filter(t=>t.symbol===s.symbol))]));
const report={
  generated_at:new Date().toISOString(),period_start:new Date(FROM).toISOString(),period_end:new Date(NOW).toISOString(),
  data_source:"LBank USDT linear perpetual market data (internal backtest only)",
  universe:symbols,coverage,errors,
  rules:{
    timeframe:"4h closed candle sets direction; 15m execution",
    long_bias:"If previous fully closed 4h candle closes above open, only LONG setups below its open are eligible during the following 4h block.",
    short_bias:"If previous fully closed 4h candle closes below open, only SHORT setups above its close are eligible during the following 4h block.",
    neutral:"Doji/equal open-close 4h candles are skipped.",
    liquidity_sweep:"15m candle wicks beyond the reference level and closes back across it (LONG: low below open and close above; SHORT: high above close and close below).",
    choch:"15m candle close breaks the latest confirmed 2-left/2-right swing pivot from before the sweep.",
    fvg:"First 3-candle FVG after CHoCH; bullish low of third candle above high of first; bearish high of third below low of first.",
    entry:"50% midpoint of the FVG on a later retest; market must touch the midpoint; entry only if still on the permitted side of the 4h reference.",
    stop:"Exact sweep wick extreme; no additional buffer because none was specified.",
    target:"2R from entry.",
    multiple_trades:"Multiple independent setups allowed in each 4h block; one trade is counted per qualifying sweep.",
    same_bar_exit:"If stop and target both touched in the same 15m candle, stop is counted first.",
    costs:"Fees, funding and slippage excluded."
  },
  overall:summary(trades),by_symbol:bySymbol,trades
};
await fs.mkdir("backtest-results",{recursive:true});
await fs.writeFile("backtest-results/h4-liquidity-choch-fvg-30d.json",JSON.stringify(report,null,2));
const headers=trades.length?Object.keys(trades[0]):[];
const csv=[headers.join(","),...trades.map(t=>headers.map(k=>{
  const s=String(t[k]??""); return /[",\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
}).join(","))].join("\n");
await fs.writeFile("backtest-results/h4-liquidity-choch-fvg-30d.csv",csv);
console.log(JSON.stringify({period_start:report.period_start,period_end:report.period_end,universe:symbols.map(x=>x.symbol),coverage,errors,overall:report.overall,by_symbol:bySymbol},null,2));
if(errors.length===symbols.length) process.exitCode=1;
