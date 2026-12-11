import fs from "node:fs/promises";

const BASE = "https://openapi.lbank.com";
const TZ = "America/New_York";
const NOW = Date.now();
const FROM = NOW - 30 * 24 * 60 * 60 * 1000;
const INTERVAL = 30 * 60 * 1000;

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

function nyParts(timestamp) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestamp));
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

function nyDateKey(timestamp) {
  const p = nyParts(timestamp);
  return `${p.year}-${p.month}-${p.day}`;
}

function isBoxCandle(c) {
  const p = nyParts(c.time);
  return p.hour === "08" && p.minute === "30";
}

async function getTopSymbols() {
  const [tickersData, symbolsData] = await Promise.all([
    post("/api/v3/market/tickers-full", {}),
    post("/api/v3/market/symbols", {})
  ]);
  const tickers = tickersData?.list || [];
  const contracts = symbolsData?.list || [];
  const active = new Set(contracts.filter(x =>
    String(x.category || "linear").toLowerCase() === "linear" &&
    Number(x.state) === 1 && String(x.status || "online").toLowerCase() === "online"
  ).map(x => String(x.symbol || "").toUpperCase()));
  const cryptoBases = new Set(("BTC ETH SOL ANT APRO ZEC EDEN KORU BNB XRP DOGE ADA AVAX SUI LINK TRX TON XLM DOT LTC BCH HYPE PEPE SHIB UNI AAVE ETC FIL NEAR ATOM ICP ARB OP INJ SEI TIA FET RENDER RNDR TAO WIF BONK FLOKI CRO XMR DASH XTZ EOS ALGO VET HBAR QNT MKR COMP SNX CRV LDO PENDLE ENA ONDO JUP PYTH WLD STRK ZRO EIGEN APT MNT POL MATIC GRT SAND MANA AXS GALA IMX CHZ ENJ CAKE DYDX GMX RUNE THETA KAVA KSM EGLD FLOW ROSE MINA ZIL IOTA NEO QTUM ONE CELO BAT ZRX YFI SUSHI 1INCH MASK CFX BLUR APE GMT MAGIC ARKM NOT TURBO POPCAT MEW BOME JTO JUP ORDI SATS RATS CORE STX KAS TON USUAL MORPHO LQTY COW ENS SAFE PAXG XAUT").split(" "));
  const contractBySymbol = new Map(contracts.map(x => [String(x.symbol || "").toUpperCase(), x]));
  const rows = tickers.map(x => ({
    symbol: String(x.s ?? x.symbol ?? "").toUpperCase(),
    turnover: Number(x.u ?? x.turnover24 ?? x.turnover)
  })).filter(x =>
    /^[A-Z0-9]+USDT$/.test(x.symbol) && active.has(x.symbol) &&
    cryptoBases.has(String(contractBySymbol.get(x.symbol)?.baseCoin || x.symbol.replace(/USDT$/, "")).toUpperCase()) &&
    Number.isFinite(x.turnover) && x.turnover > 0
  ).sort((a, b) => b.turnover - a.turnover);
  if (rows.length < 10) throw new Error("Fewer than 10 active USDT crypto perpetuals matched the crypto-only allowlist.");
  return rows.slice(0, 10);
}

async function getCandles(symbol) {
  // LBank returns up to 1,000 records. Fetch the latest page, then page backward from its oldest candle.
  const fetchPage = async (body) => {
    const data = await post("/api/v3/market/kline", {
      symbol, interval: "30m", limit: 1000, type: "mark", ...body
    });
    return Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
  };
  const latest = await fetchPage({});
  const oldestRaw = latest.map(r => Number(r.timestamp ?? r.time ?? r.t)).filter(Number.isFinite).sort((a,b)=>a-b)[0];
  let rows = [...latest];
  if (oldestRaw) {
    const oldestMs = oldestRaw < 1e12 ? oldestRaw * 1000 : oldestRaw;
    if (oldestMs > FROM) rows = rows.concat(await fetchPage({ startTime: oldestMs - 1 }));
  }
  const all = [];
  for (const row of rows) {
    const rawTime = Number(row.timestamp ?? row.time ?? row.t);
    const time = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime;
    const c = {
      time, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close)
    };
    if ([c.time, c.open, c.high, c.low, c.close].every(Number.isFinite) &&
        c.time >= FROM && c.time + INTERVAL <= NOW &&
        c.open > 0 && c.low > 0 && c.high >= c.low &&
        c.open >= c.low && c.open <= c.high &&
        c.close >= c.low && c.close <= c.high) all.push(c);
  }
  const unique = [...new Map(all.map(c => [c.time, c])).values()].sort((a, b) => a.time - b.time);
  console.log(`${symbol}: raw candles=${rows.length}, normalized=${unique.length}, first=${unique[0]?.time ? new Date(unique[0].time).toISOString() : "none"}`);
  return unique;
}

function simulate(symbol, candles, rr) {
  const trades = [];
  const byDay = new Map();
  for (let i = 0; i < candles.length; i++) {
    if (isBoxCandle(candles[i])) byDay.set(nyDateKey(candles[i].time), i);
  }

  for (const [day, boxIndex] of [...byDay.entries()].sort((a, b) => a[1] - b[1])) {
    const box = candles[boxIndex];
    let breakoutIndex = -1;
    let side = null;
    for (let j = boxIndex + 1; j < candles.length; j++) {
      const candleDay = nyDateKey(candles[j].time);
      if (candleDay !== day) break;
      if (candles[j].close > box.high) { breakoutIndex = j; side = "LONG"; break; }
      if (candles[j].close < box.low) { breakoutIndex = j; side = "SHORT"; break; }
    }
    if (breakoutIndex < 0) continue;

    const entry = candles[breakoutIndex].close;
    const stop = side === "LONG" ? box.low : box.high;
    const risk = side === "LONG" ? entry - stop : stop - entry;
    if (!(risk > 0)) continue;
    const isMargin30 = rr === "margin30";
    const target = isMargin30
      ? entry * (side === "LONG" ? 1.03 : 0.97)
      : side === "LONG" ? entry + rr * risk : entry - rr * risk;
    let outcome = "OPEN";
    let exit = null;
    let exitTime = null;

    for (let k = breakoutIndex + 1; k < candles.length; k++) {
      const c = candles[k];
      const stopHit = side === "LONG" ? c.low <= stop : c.high >= stop;
      const targetHit = side === "LONG" ? c.high >= target : c.low <= target;
      // Conservative handling if both barriers are touched in the same 30m candle.
      if (stopHit) { outcome = "LOSS"; exit = stop; exitTime = c.time; break; }
      if (targetHit) { outcome = "WIN"; exit = target; exitTime = c.time; break; }
    }
    // No time-based exit was specified: positions remain open until SL/TP or the data boundary.
    const pnlR = outcome === "WIN" ? (isMargin30 ? 0 : rr) : outcome === "LOSS" ? -1 : 0;
    const pnlUsd = outcome === "WIN" ? 3 : outcome === "LOSS" ? -(100 * risk / entry) : 0;
    trades.push({
      symbol, date_ny: day, side, rr: isMargin30 ? "margin30" : rr,
      margin_usd: isMargin30 ? 10 : "", leverage: isMargin30 ? 10 : "",
      notional_usd: isMargin30 ? 100 : "", target_roi_on_margin_pct: isMargin30 ? 30 : "",
      pnl_usd: isMargin30 ? Number(pnlUsd.toFixed(4)) : "",
      realized_margin_roi_pct: isMargin30 && outcome !== "OPEN" ? Number((pnlUsd / 10 * 100).toFixed(2)) : "",
      box_high: box.high, box_low: box.low,
      breakout_time_utc: new Date(candles[breakoutIndex].time).toISOString(),
      entry, stop, target, exit_time_utc: exitTime ? new Date(exitTime).toISOString() : "",
      exit, outcome, pnl_r: Number(pnlR.toFixed(4))
    });
  }
  return trades;
}

function summarize(trades, rr) {
  const closed = trades.filter(t => t.outcome === "WIN" || t.outcome === "LOSS");
  const wins = closed.filter(t => t.outcome === "WIN").length;
  const losses = closed.length - wins;
  const open = trades.filter(t => t.outcome === "OPEN");
  const sumR = closed.reduce((s, t) => s + t.pnl_r, 0);
  return {
    rr, trades_total: trades.length, wins, losses,
    win_rate_closed_pct: closed.length ? Number((wins / closed.length * 100).toFixed(2)) : null,
    still_open_at_data_end: open.length,
    total_realized_pnl_R: Number(sumR.toFixed(3)),
    average_realized_R_per_closed_trade: closed.length ? Number((sumR / closed.length).toFixed(3)) : null
  };
}

const symbols = await getTopSymbols();
const allTrades = [];
const errors = [];
for (const item of symbols) {
  try {
    const candles = await getCandles(item.symbol);
    for (const rr of [1, 2, 3, "margin30"]) allTrades.push(...simulate(item.symbol, candles, rr));
    console.log(`${item.symbol}: ${candles.length} closed 30m candles`);
  } catch (error) {
    errors.push({ symbol: item.symbol, error: String(error?.message || error) });
  }
}

const report = {
  generated_at: new Date().toISOString(),
  period_start: new Date(FROM).toISOString(),
  period_end: new Date(NOW).toISOString(),
  timezone: TZ,
  timeframe: "30m",
  universe: symbols,
  rules: {
    box_candle: "08:30 America/New_York; high/low include wicks",
    breakout: "first 30m candle close beyond box edge; entry at that candle close",
    stop: "exact opposite box edge",
    daily_limit: "one trade per symbol per New York calendar day",
    same_bar_stop_target: "stop first",
    exit_rule: "no time-based exit; remain open until stop/target or end of historical data"
  },
  summaries: [
    summarize(allTrades.filter(t => t.rr === 1), 1),
    summarize(allTrades.filter(t => t.rr === 2), 2),
    summarize(allTrades.filter(t => t.rr === 3), 3),
    {
      mode: "10 USD margin, 10x leverage, 100 USD notional, take profit at +30% margin ROI (3% favorable price move)",
      ...summarize(allTrades.filter(t => t.rr === "margin30"), "margin30"),
      total_realized_pnl_usd: Number(allTrades.filter(t => t.rr === "margin30").reduce((sum, t) => sum + (t.pnl_usd || 0), 0).toFixed(2)),
      average_realized_margin_roi_pct: (() => {
        const closed = allTrades.filter(t => t.rr === "margin30" && t.outcome !== "OPEN");
        return closed.length ? Number((closed.reduce((sum, t) => sum + Number(t.realized_margin_roi_pct || 0), 0) / closed.length).toFixed(2)) : null;
      })()
    }
  ],
  errors,
  trades: allTrades
};
await fs.mkdir("backtest-results", { recursive: true });
await fs.writeFile("backtest-results/ny-0830-breakout-30d.json", JSON.stringify(report, null, 2));
const csvRows = allTrades.map(t => Object.values(t).map(v => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}).join(","));
const headers = allTrades.length ? Object.keys(allTrades[0]).join(",") : "symbol,date_ny,side,rr,outcome";
await fs.writeFile("backtest-results/ny-0830-breakout-30d.csv", [headers, ...csvRows].join("\n"));
console.log(JSON.stringify({
  universe: symbols,
  summaries: report.summaries,
  errors,
  csv: "backtest-results/ny-0830-breakout-30d.csv"
}, null, 2));
if (errors.length === symbols.length) process.exitCode = 1;
