// Historical, no-lookahead backtest for the existing five-analyst Toobit ensemble.
// Public market data only. This script has no account, wallet, signing, or order API.

import { analyzeXautEnsemble } from "../experimental/xaut-multi-agent.mjs";
import { PaperTradingEngine, discoverToobitTradableFutures } from "../experimental/toobit-paper-engine.mjs";

const DAY = 86_400_000;
const INTERVALS = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
const NOW = Date.now();
const HOLDOUT_DAYS = 60;
const TRAIN_DAYS = 180;
const WARMUP_DAYS = 15;
const DATA_START = NOW - (TRAIN_DAYS + HOLDOUT_DAYS + WARMUP_DAYS) * DAY;
const TRAIN_START = NOW - (TRAIN_DAYS + HOLDOUT_DAYS) * DAY;
const HOLDOUT_START = NOW - HOLDOUT_DAYS * DAY;
const DATA_END = NOW;
const OUTPUT = process.env.BACKTEST_OUTPUT || "toobit-five-analyst-backtest";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let requestQueue = Promise.resolve();
async function publicJson(url) {
  const task = requestQueue.then(async () => {
    await sleep(130);
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("Toobit HTTP " + response.status + " for " + url);
    return response.json();
  });
  requestQueue = task.catch(() => {});
  return task;
}

function contractSymbols(payload) {
  const contracts = Array.isArray(payload.contracts) ? payload.contracts : [];
  return contracts.map(c => {
    const symbol = String(c.symbol || c.contractCode || c.contractName || "").trim().toUpperCase();
    const status = String(c.status || "").toUpperCase();
    const type = String(c.type || c.contractType || "FUTURE").toUpperCase();
    const quote = String(c.quoteAsset || c.quoteCoin || c.marginAsset || "USDT").toUpperCase();
    return { symbol, status, type, quote, inverse: c.inverse === true, raw: c };
  }).filter(c => c.symbol && c.status === "TRADING" &&
    ["FUTURE", "PERPETUAL", "SWAP"].includes(c.type) && c.quote === "USDT" && !c.inverse)
    .map(c => ({ symbol: c.symbol, metadata: c.raw }));
}

function dataCoverage(data, start, end) {
  const result = {};
  for (const [key, step] of Object.entries(INTERVALS)) {
    const candles = data[key === "15m" ? "m15" : key === "1h" ? "h1" : "h4"] || [];
    result[key] = candles.length ? {
      count: candles.length,
      first: new Date(candles[0].time).toISOString(),
      last: new Date(candles[candles.length - 1].time).toISOString(),
      firstGapDays: +((candles[0].time - start) / DAY).toFixed(2),
      lastGapDays: +((end - (candles[candles.length - 1].time + step)) / DAY).toFixed(2),
    } : { count: 0, first: null, last: null, firstGapDays: null, lastGapDays: null };
  }
  return result;
}

function parseKline(row) {
  return {
    time: Number(row[0]), open: Number(row[1]), high: Number(row[2]),
    low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]),
  };
}

async function fetchHistory(symbol, interval, start, end) {
  const step = INTERVALS[interval];
  const all = new Map();
  // Toobit caps klines at 1000 rows. Request bounded 999-candle windows
  // rather than a single 240-day range, which silently truncates at the cap.
  const windowBars = 999;
  let cursor = start;
  let pages = 0;
  const maxPages = Math.ceil((end - start) / (step * windowBars)) + 2;
  while (cursor < end && pages < maxPages) {
    const windowEnd = Math.min(end - 1, cursor + step * (windowBars - 1));
    const url = new URL("https://api.toobit.com/quote/v1/klines");
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("startTime", String(cursor));
    url.searchParams.set("endTime", String(windowEnd));
    url.searchParams.set("limit", "1000");
    const payload = await publicJson(url);
    if (!Array.isArray(payload)) throw new Error("Unexpected " + interval + " kline payload for " + symbol);
    const rows = payload.map(parseKline).filter(c =>
      [c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite) &&
      c.time >= cursor && c.time <= windowEnd && c.time < end &&
      c.low > 0 && c.high >= c.low &&
      c.open >= c.low && c.open <= c.high && c.close >= c.low && c.close <= c.high
    );
    for (const candle of rows) all.set(candle.time, candle);
    cursor = windowEnd + step;
    pages++;
  }
  const result = [...all.values()].sort((a,b) => a.time - b.time);
  if (result.length > 1000 && pages < 2) {
    throw new Error("Pagination validation failed for " + symbol + " " + interval);
  }
  return result;
}
function upperBoundClosed(candles, timestamp, intervalMs) {
  let lo = 0, hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].time + intervalMs <= timestamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function stopFor(direction, history, entry) {
  const prior = history.slice(-9, -1);
  if (prior.length !== 8) return null;
  const ranges = history.slice(-15, -1).map(c => c.high - c.low);
  if (ranges.length !== 14) return null;
  const avgRange = ranges.reduce((sum,x) => sum + x, 0) / ranges.length;
  const swing = direction === "LONG" ? Math.min(...prior.map(c => c.low)) : Math.max(...prior.map(c => c.high));
  const stop = direction === "LONG" ? swing - 0.2 * avgRange : swing + 0.2 * avgRange;
  const riskPct = Math.abs(entry - stop) / entry;
  return Number.isFinite(stop) && riskPct >= 0.0025 && riskPct <= 0.015 ? stop : null;
}

function newBook() {
  return {
    engine: new PaperTradingEngine({
      mode: "paper", initialBalance: 100, leverage: 10, riskPerTradePct: 0.01,
      maxDailyLossPct: 0.03, maxOpenPositions: 3, maxMarginUsagePct: 0.8,
    }),
    closed: [], openSides: new Map(), opens: 0, target1Hits: 0, stopEvents: 0,
    signalLong: 0, signalShort: 0, vetoes: 0, scoreSum: 0, scoreCount: 0,
    perSymbol: new Map(),
  };
}

function consume(book, symbol, candle, decision, analysis) {
  if (analysis) {
    if (analysis.decision === "LONG") book.signalLong++;
    if (analysis.decision === "SHORT") book.signalShort++;
    if (analysis.vetoed) book.vetoes++;
    if (Number.isFinite(analysis.decisionScore)) {
      book.scoreSum += analysis.decisionScore;
      book.scoreCount++;
    }
  }
  const result = book.engine.onClosedCandle({ symbol, candle, decision });
  for (const event of result.events) {
    if (event.type === "OPEN") {
      book.opens++;
      book.openSides.set(symbol, event.side);
      const row = book.perSymbol.get(symbol) || { opens: 0, closes: 0, netPnl: 0 };
      row.opens++;
      book.perSymbol.set(symbol, row);
    } else if (event.type === "PARTIAL_CLOSE" && event.reason === "TARGET_1") {
      book.target1Hits++;
    } else if (event.type === "PARTIAL_CLOSE" && event.reason === "STOP") {
      book.stopEvents++;
    } else if (event.type === "CLOSE") {
      const side = book.openSides.get(symbol) || "UNKNOWN";
      book.closed.push({
        symbol, side, openedSide: side, closedAt: event.time,
        netPnl: Number(event.netPnl) || 0, reason: event.reason,
      });
      book.openSides.delete(symbol);
      const row = book.perSymbol.get(symbol) || { opens: 0, closes: 0, netPnl: 0 };
      row.closes++;
      row.netPnl += Number(event.netPnl) || 0;
      book.perSymbol.set(symbol, row);
    }
  }
}

function stats(trades) {
  const wins = trades.filter(t => t.netPnl > 0);
  const losses = trades.filter(t => t.netPnl < 0);
  const grossWin = wins.reduce((s,t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s,t) => s + t.netPnl, 0));
  const net = trades.reduce((s,t) => s + t.netPnl, 0);
  return {
    trades: trades.length, wins: wins.length, losses: losses.length,
    breakeven: trades.length - wins.length - losses.length,
    winRatePct: trades.length ? +(100 * wins.length / trades.length).toFixed(2) : 0,
    netPnlUsdt: +net.toFixed(6),
    endingBalanceUsdt: +(100 + net).toFixed(6),
    returnPct: +net.toFixed(4),
    profitFactor: grossLoss ? +(grossWin / grossLoss).toFixed(4) : grossWin ? null : 0,
    averageTradeUsdt: trades.length ? +(net / trades.length).toFixed(6) : 0,
    averageWinUsdt: wins.length ? +(grossWin / wins.length).toFixed(6) : 0,
    averageLossUsdt: losses.length ? +(-grossLoss / losses.length).toFixed(6) : 0,
  };
}

function bookReport(book) {
  const trades = book.closed;
  const bySide = {};
  for (const side of ["LONG", "SHORT"]) bySide[side] = stats(trades.filter(t => t.side === side));
  const bySymbol = [...book.perSymbol.entries()].map(([symbol,x]) => ({
    symbol, opens: x.opens, closes: x.closes, netPnlUsdt: +x.netPnl.toFixed(6),
  })).sort((a,b) => b.netPnlUsdt - a.netPnlUsdt);
  return {
    ...stats(trades), bySide,
    openedPositions: book.opens, openPositionsAtEnd: book.engine.summary.openPositions,
    target1PartialCloses: book.target1Hits, stopPartialCloses: book.stopEvents,
    longSignals: book.signalLong, shortSignals: book.signalShort,
    riskVetoes: book.vetoes,
    averageDecisionScore: book.scoreCount ? +(book.scoreSum / book.scoreCount).toFixed(2) : 0,
    maxRealizedBalanceDrawdownPct: book.engine.summary.maxDrawdownPct,
    dailyLossHaltedAtEnd: book.engine.summary.halted,
    bySymbol,
    closedTrades: trades,
  };
}

async function main() {
  console.log("Fetching active Toobit USDT-M futures universe...");
  const exchangeInfo = await publicJson("https://api.toobit.com/api/v1/exchangeInfo");
  const universe = contractSymbols(exchangeInfo);
  if (!universe.length) throw new Error("No active USDT-M futures contracts were returned by exchangeInfo.");
  console.log("Active contracts: " + universe.length);

  const datasets = new Map();
  let completed = 0;
  const queue = [...universe];
  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      try {
        const [m15,h1,h4] = await Promise.all([
          fetchHistory(item.symbol, "15m", DATA_START, DATA_END),
          fetchHistory(item.symbol, "1h", DATA_START, DATA_END),
          fetchHistory(item.symbol, "4h", DATA_START, DATA_END),
        ]);
        datasets.set(item.symbol, { m15,h1,h4 });
        completed++;
        const coverage = dataCoverage({ m15, h1, h4 }, DATA_START, DATA_END);
        datasets.set(item.symbol, { m15, h1, h4, coverage });
        console.log("HISTORY " + completed + "/" + universe.length + " " + item.symbol +
          " 15m=" + m15.length + " 1h=" + h1.length + " 4h=" + h4.length +
          " coverage=" + JSON.stringify(coverage));
      } catch (error) {
        datasets.set(item.symbol, { error: String(error?.message || error) });
        completed++;
        console.log("HISTORY_ERROR " + item.symbol + " " + String(error?.message || error));
      }
    }
  }
  await Promise.all([worker(),worker()]);

  const train = newBook();
  const holdout = newBook();
  const eventsByTime = new Map();
  for (const [symbol,data] of datasets.entries()) if (data.m15) {
    for (let i = 1; i < data.m15.length; i++) {
      const c = data.m15[i];
      if (c.time < TRAIN_START || c.time + INTERVALS["15m"] > DATA_END) continue;
      if (!eventsByTime.has(c.time)) eventsByTime.set(c.time, []);
      eventsByTime.get(c.time).push({ symbol, index: i });
    }
  }
  const times = [...eventsByTime.keys()].sort((a,b) => a-b);
  console.log("Simulating " + times.length + " synchronized 15m timestamps...");
  let processed = 0;

  for (const time of times) {
    for (const item of eventsByTime.get(time)) {
      const symbol = item.symbol;
      const data = datasets.get(symbol);
      const i = item.index;
      const candle = data.m15[i];
      const m15History = data.m15.slice(Math.max(0,i-60),i);
      const h1End = upperBoundClosed(data.h1,time,INTERVALS["1h"]);
      const h4End = upperBoundClosed(data.h4,time,INTERVALS["4h"]);
      if (m15History.length < 60 || h1End < 60 || h4End < 55) continue;
      const h1History = data.h1.slice(h1End-60,h1End);
      const h4History = data.h4.slice(h4End-55,h4End);
      let analysis = null, decision = null;
      try {
        analysis = analyzeXautEnsemble({ h1:h1History, m15:m15History, h4:h4History });
        if (analysis.decision === "LONG" || analysis.decision === "SHORT") {
          const stop = stopFor(analysis.decision,m15History,candle.open);
          if (stop !== null) decision = { ...analysis, stop };
        }
      } catch {}
      if (time >= TRAIN_START && time < HOLDOUT_START) consume(train,symbol,candle,decision,analysis);
      if (time >= HOLDOUT_START && time < DATA_END) consume(holdout,symbol,candle,decision,analysis);
    }
    processed++;
    if (processed % 1000 === 0) console.log("PROGRESS " + processed + "/" + times.length);
  }

  const report = {
    title: "Toobit five-analyst historical paper backtest",
    generatedAt: new Date().toISOString(),
    venue: "Toobit USDT-M linear futures",
    mode: "historical_paper_simulation_only",
    safety: "Public market-data GET only; no account credentials, wallet, signing, or orders.",
    strategy: "Existing four deterministic analysts plus one risk critic; unchanged thresholds and 1.5R/2.5R paper exits.",
    settings: {
      leverage: 10, initialBalanceUsdtPerPeriod: 100, riskPerTradePct: 1,
      dailyLossLimitPct: 3, maxOpenPositions: 3, maxMarginUsagePct: 80,
      feePerSidePct: 0.05, slippagePerSidePct: 0.02,
      trainDays: TRAIN_DAYS, holdoutDays: HOLDOUT_DAYS, warmupDays: WARMUP_DAYS,
      dataStart: new Date(DATA_START).toISOString(),
      trainStart: new Date(TRAIN_START).toISOString(),
      holdoutStart: new Date(HOLDOUT_START).toISOString(),
      dataEnd: new Date(DATA_END).toISOString(),
      intervals: ["15m","1h","4h"],
    },
    universe: {
      activeContractsAtRunTime: universe.length,
      successfullyFetched: [...datasets.values()].filter(x => x.m15).length,
      coverageSummary: Object.fromEntries(["15m","1h","4h"].map(tf => {
        const key = tf === "15m" ? "m15" : tf === "1h" ? "h1" : "h4";
        const counts = [...datasets.values()].filter(x => x[key]).map(x => x[key].length);
        return [tf, counts.length ? { minCandles: Math.min(...counts), maxCandles: Math.max(...counts), medianCandles: counts.sort((a,b)=>a-b)[Math.floor(counts.length/2)] } : null];
      })),
      failed: [...datasets.entries()].filter(([,x]) => x.error).map(([symbol,x]) => ({symbol,error:x.error})),
      symbols: universe.map(x => x.symbol),
      coverageBySymbol: Object.fromEntries([...datasets.entries()].filter(([,x])=>x.coverage).map(([symbol,x])=>[symbol,x.coverage])),
      caveat: "Current active contracts only; delisted historical contracts are not reconstructed, so survivorship bias is possible.",
    },
    methodology: {
      noLookahead: "Each entry uses the next 15m candle open; 1h and 4h bars are included only after their close time is <= entry timestamp.",
      intrabar: "If stop and target are both touched in one candle, stop is assumed first.",
      positionManagement: "50% at 1.5R; remaining 50% at 2.5R; stop moves to breakeven after TP1.",
      costs: "0.05% fee and 0.02% slippage per side as simulation assumptions.",
      independentHoldout: "Holdout uses a separate fresh 100 USDT paper account and unchanged strategy settings.",
      drawdown: "Reported drawdown is based on realized balance; intratrade unrealized drawdown is not included.",
    },
    development180d: bookReport(train),
    independentHoldout60d: bookReport(holdout),
  };

  const fs = await import("node:fs/promises");
  await fs.mkdir(OUTPUT,{recursive:true});
  await fs.writeFile(OUTPUT + "/report.json",JSON.stringify(report,null,2));
  const trades = [
    ["period","symbol","side","closedAt","netPnlUsdt","reason"],
    ...train.closed.map(t => ["development180d",t.symbol,t.side,new Date(t.closedAt).toISOString(),t.netPnl,t.reason]),
    ...holdout.closed.map(t => ["holdout60d",t.symbol,t.side,new Date(t.closedAt).toISOString(),t.netPnl,t.reason]),
  ];
  const csv = trades.map(row => row.map(v => '"' + String(v ?? "").replaceAll('"','""') + '"').join(",")).join("\n");
  await fs.writeFile(OUTPUT + "/trades.csv",csv);
  console.log("BACKTEST_COMPLETE");
  console.log(JSON.stringify({
    universe: report.universe,
    development180d: {trades:report.development180d.trades,winRatePct:report.development180d.winRatePct,netPnlUsdt:report.development180d.netPnlUsdt,profitFactor:report.development180d.profitFactor,maxDrawdownPct:report.development180d.maxRealizedBalanceDrawdownPct},
    independentHoldout60d: {trades:report.independentHoldout60d.trades,winRatePct:report.independentHoldout60d.winRatePct,netPnlUsdt:report.independentHoldout60d.netPnlUsdt,profitFactor:report.independentHoldout60d.profitFactor,maxDrawdownPct:report.independentHoldout60d.maxRealizedBalanceDrawdownPct}
  },null,2));
}

main().catch(error => { console.error("BACKTEST_FAILED",error); process.exitCode = 1; });
