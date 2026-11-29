import fs from "node:fs/promises";

const BASE = "https://futures.kraken.com";
const INTERVAL = "15m";
const BAR = 15 * 60_000;
const HTF = 4 * 60 * 60_000;
const DAYS = Number(process.env.BACKTEST_DAYS || 180);
const START = Date.now() - DAYS * 86_400_000;
const END = Date.now();
const FEE = 0.0005;
const INITIAL = 10_000;
const ALLOCATION = 0.10;
const RR = 2;
const ATR_LEN = 14;
const ATR_MULT = 1;
const BODY_MULT = 1.5;
const MAX_AGE = 100;
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const SWEEP_LOOKBACK = 10;
const SWEEP_WINDOW = 10;

export const VARIANTS = [
  { id: "baseline", label: "Original baseline", sweep: false, bodyClose: false, session: false, breakeven: false, structuralStop: false },
  { id: "body-close", label: "Strong body close near candle extreme", sweep: false, bodyClose: true, session: false, breakeven: false, structuralStop: false },
  { id: "liquidity-sweep", label: "Liquidity sweep required", sweep: true, bodyClose: false, session: false, breakeven: false, structuralStop: false },
  { id: "ny-session", label: "New York Silver Bullet windows", sweep: false, bodyClose: false, session: true, breakeven: false, structuralStop: false },
  { id: "breakeven-1r", label: "Move stop to entry at 1R", sweep: false, bodyClose: false, session: false, breakeven: true, structuralStop: false },
  { id: "structural-stop", label: "Stop beyond zone and signal candle", sweep: false, bodyClose: false, session: false, breakeven: false, structuralStop: true },
  { id: "confluence", label: "Sweep + body close + NY session + BE + structural stop", sweep: true, bodyClose: true, session: true, breakeven: true, structuralStop: true }
];

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response.json();
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadInstruments() {
  const payload = await getJson(`${BASE}/derivatives/api/v3/instruments`);
  const instruments = payload.instruments ?? payload.result?.instruments ?? [];
  return instruments.filter(x => x.tradeable !== false && /^PF_/.test(x.symbol || ""));
}

async function loadCandles(symbol) {
  const candles = [];
  const chunk = 450;
  let from = Math.floor(START / 1000);
  const end = Math.floor(END / 1000);
  while (from < end) {
    const to = Math.min(end, from + chunk * BAR / 1000);
    const url = new URL(`${BASE}/api/charts/v1/trade/${encodeURIComponent(symbol)}/${INTERVAL}`);
    url.searchParams.set("from", String(from));
    url.searchParams.set("to", String(to));
    url.searchParams.set("count", String(chunk));
    const payload = await getJson(url);
    if (!Array.isArray(payload.candles)) throw new Error("Unexpected Kraken candles response");
    for (const candle of payload.candles) candles.push({
      time: Number(candle.time), open: +candle.open, high: +candle.high,
      low: +candle.low, close: +candle.close, volume: +candle.volume
    });
    if (to <= from) break;
    from = to;
    await sleep(100);
  }
  const unique = new Map();
  for (const candle of candles) {
    if ([candle.time, candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) unique.set(candle.time, candle);
  }
  return [...unique.values()].sort((a, b) => a.time - b.time);
}

function atrSeries(candles) {
  const tr = candles.map((c, i) => i === 0 ? c.high - c.low :
    Math.max(c.high - c.low, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close)));
  const out = Array(candles.length).fill(null);
  if (candles.length <= ATR_LEN) return out;
  let value = tr.slice(1, ATR_LEN + 1).reduce((sum, x) => sum + x, 0) / ATR_LEN;
  out[ATR_LEN] = value;
  for (let i = ATR_LEN + 1; i < candles.length; i++) {
    value = (value * (ATR_LEN - 1) + tr[i]) / ATR_LEN;
    out[i] = value;
  }
  return out;
}

function htfEmaAt(candles) {
  const buckets = new Map();
  for (const c of candles) {
    const end = Math.floor(c.time / HTF) * HTF + HTF;
    const bar = buckets.get(end) || { time: end, high: c.high, low: c.low, close: c.close, count: 0 };
    bar.high = Math.max(bar.high, c.high);
    bar.low = Math.min(bar.low, c.low);
    bar.close = c.close;
    bar.count++;
    buckets.set(end, bar);
  }
  const bars = [...buckets.values()].filter(x => x.count === HTF / BAR).sort((a, b) => a.time - b.time);
  const values = new Map();
  let ema = null;
  const alpha = 2 / 51;
  for (const bar of bars) {
    ema = ema === null ? bar.close : bar.close * alpha + ema * (1 - alpha);
    values.set(bar.time, ema);
  }
  const out = [];
  let cursor = 0, latest = null;
  for (const c of candles) {
    const closeTime = c.time + BAR;
    while (cursor < bars.length && bars[cursor].time <= closeTime) {
      latest = values.get(bars[cursor].time);
      cursor++;
    }
    out.push(latest);
  }
  return out;
}

function isNyWindow(timestamp) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestamp));
  const hour = Number(parts.find(x => x.type === "hour").value);
  const minute = Number(parts.find(x => x.type === "minute").value);
  const t = hour * 60 + minute;
  return (t >= 10 * 60 && t < 11 * 60) || (t >= 14 * 60 && t < 15 * 60);
}

function hasRecentSweep(candles, index, direction) {
  const first = Math.max(SWEEP_LOOKBACK, index - SWEEP_WINDOW);
  for (let j = first; j < index; j++) {
    const prior = candles.slice(j - SWEEP_LOOKBACK, j);
    const bar = candles[j];
    const priorLow = Math.min(...prior.map(x => x.low));
    const priorHigh = Math.max(...prior.map(x => x.high));
    if (direction === 1 && bar.low < priorLow && bar.close > priorLow) return true;
    if (direction === -1 && bar.high > priorHigh && bar.close < priorHigh) return true;
  }
  return false;
}

function closeQuality(candle, direction) {
  const range = candle.high - candle.low;
  if (!(range > 0)) return false;
  const closePosition = (candle.close - candle.low) / range;
  return direction === 1 ? closePosition >= 0.75 : closePosition <= 0.25;
}

function runVariant(symbol, candles, atr, htf, config) {
  const zones = [];
  const trades = [];
  let equity = INITIAL;
  let position = null;
  let peak = INITIAL, maxDrawdownPct = 0;

  for (let i = 2; i < candles.length - 1; i++) {
    const candle = candles[i], previous = candles[i - 1], a = atr[i];
    if (candle.low > candles[i - 2].high) zones.push({ top: candle.low, bot: candles[i - 2].high, bull: true, index: i, active: true });
    if (candle.high < candles[i - 2].low) zones.push({ top: candles[i - 2].low, bot: candle.high, bull: false, index: i, active: true });

    if (position) {
      if (config.breakeven && !position.beMoved) {
        const oneR = position.entry + position.dir * position.risk;
        const reached = position.dir === 1 ? candle.high >= oneR : candle.low <= oneR;
        if (reached) {
          position.sl = position.entry;
          position.beMoved = true;
        }
      }
      let exit = null, reason = null;
      if (position.dir === 1) {
        if (candle.low <= position.sl) { exit = position.sl; reason = position.beMoved ? "BE" : "SL"; }
        else if (candle.high >= position.tp) { exit = position.tp; reason = "TP"; }
      } else {
        if (candle.high >= position.sl) { exit = position.sl; reason = position.beMoved ? "BE" : "SL"; }
        else if (candle.low <= position.tp) { exit = position.tp; reason = "TP"; }
      }
      if (exit !== null) {
        const gross = (exit - position.entry) * position.qty * position.dir;
        const fees = (position.entry * position.qty + exit * position.qty) * FEE;
        const net = gross - fees;
        equity += net;
        trades.push({ side: position.dir === 1 ? "LONG" : "SHORT", reason, net, gross, fees, entry: position.entry, exit });
        position = null;
      }
    }

    let direction = 0, stop = null, target = null, zoneChosen = null;
    if (a !== null && htf[i] !== null) {
      for (const zone of zones) {
        if (!zone.active) continue;
        if (i - zone.index > MAX_AGE) { zone.active = false; continue; }
        const up = candle.close > htf[i], down = candle.close < htf[i];
        const longBreak = !zone.bull && candle.close > zone.top && previous.close <= zone.top;
        const shortBreak = zone.bull && candle.close < zone.bot && previous.close >= zone.bot;
        const longDirect = zone.bull && candle.close > zone.top && previous.close <= zone.top;
        const shortDirect = !zone.bull && candle.close < zone.bot && previous.close >= zone.bot;
        const candidates = [
          { dir: 1, ok: longBreak && up, z: zone },
          { dir: -1, ok: shortBreak && down, z: zone },
          { dir: 1, ok: longDirect && up, z: zone },
          { dir: -1, ok: shortDirect && down, z: zone }
        ];
        for (const candidate of candidates) {
          if (direction !== 0 || !candidate.ok) continue;
          const dir = candidate.dir;
          const body = dir === 1 ? candle.close - candle.open : candle.open - candle.close;
          if (body <= a * BODY_MULT) continue;
          if (config.bodyClose && !closeQuality(candle, dir)) continue;
          if (config.sweep && !hasRecentSweep(candles, i, dir)) continue;
          if (config.session && !isNyWindow(candle.time + BAR)) continue;
          let sl = dir === 1 ? zone.bot - a * ATR_MULT : zone.top + a * ATR_MULT;
          if (config.structuralStop) {
            sl = dir === 1
              ? Math.min(zone.bot, candle.low) - 0.25 * a
              : Math.max(zone.top, candle.high) + 0.25 * a;
          }
          const risk = Math.abs(candle.close - sl);
          if (!(risk > 0)) continue;
          direction = dir;
          stop = sl;
          target = candle.close + dir * risk * RR;
          zoneChosen = zone;
        }
      }
    }

    if (direction !== 0 && !position && i + 1 < candles.length) {
      const entry = candles[i + 1].open;
      const risk = Math.abs(entry - stop);
      if (risk > 0 && ((direction === 1 && stop < entry && target > entry) || (direction === -1 && stop > entry && target < entry))) {
        const qty = equity * ALLOCATION / entry;
        position = { dir: direction, entry, sl: stop, tp: target, qty, risk, beMoved: false };
        if (zoneChosen) zoneChosen.active = false;
      }
    }
    peak = Math.max(peak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, peak > 0 ? (peak - equity) / peak * 100 : 0);
  }

  if (position) {
    const last = candles.at(-1), exit = last.close;
    const gross = (exit - position.entry) * position.qty * position.dir;
    const fees = (position.entry * position.qty + exit * position.qty) * FEE;
    const net = gross - fees;
    equity += net;
    trades.push({ side: position.dir === 1 ? "LONG" : "SHORT", reason: "EOD", net, gross, fees, entry: position.entry, exit });
  }
  const winners = trades.filter(x => x.net > 0);
  const grossWin = winners.reduce((s, x) => s + x.net, 0);
  const grossLoss = Math.abs(trades.filter(x => x.net < 0).reduce((s, x) => s + x.net, 0));
  const long = trades.filter(x => x.side === "LONG");
  const short = trades.filter(x => x.side === "SHORT");
  const sideStats = xs => ({
    trades: xs.length,
    wins: xs.filter(x => x.net > 0).length,
    winRate: xs.length ? 100 * xs.filter(x => x.net > 0).length / xs.length : 0,
    netPnl: xs.reduce((s, x) => s + x.net, 0)
  });
  return {
    symbol, trades: trades.length, wins: winners.length, losses: trades.length - winners.length,
    winRate: trades.length ? 100 * winners.length / trades.length : 0,
    netPnl: equity - INITIAL, returnPct: (equity / INITIAL - 1) * 100,
    profitFactor: grossLoss ? grossWin / grossLoss : null,
    maxDrawdownPct, long: sideStats(long), short: sideStats(short)
  };
}

function aggregate(id, label, results) {
  const valid = results.filter(Boolean);
  const trades = valid.reduce((s, x) => s + x.trades, 0);
  const wins = valid.reduce((s, x) => s + x.wins, 0);
  const pnl = valid.reduce((s, x) => s + x.netPnl, 0);
  const initialCapital = valid.length * INITIAL;
  const grossProfit = valid.reduce((s, x) => s + (x.profitFactor ?? 0) * Math.max(0, -x.netPnl), 0);
  const grossLoss = valid.reduce((s, x) => s + Math.max(0, -x.netPnl), 0);
  const long = valid.reduce((s, x) => ({ trades: s.trades + x.long.trades, wins: s.wins + x.long.wins, netPnl: s.netPnl + x.long.netPnl }), { trades: 0, wins: 0, netPnl: 0 });
  const short = valid.reduce((s, x) => ({ trades: s.trades + x.short.trades, wins: s.wins + x.short.wins, netPnl: s.netPnl + x.short.netPnl }), { trades: 0, wins: 0, netPnl: 0 });
  return {
    id, label, markets: valid.length, trades, wins, losses: trades - wins,
    winRate: trades ? wins / trades * 100 : 0,
    netPnl: pnl, returnPctOnCombinedInitialCapital: initialCapital ? pnl / initialCapital * 100 : 0,
    profitFactorApprox: grossLoss ? grossProfit / grossLoss : null,
    avgMarketMaxDrawdownPct: valid.length ? valid.reduce((s, x) => s + x.maxDrawdownPct, 0) / valid.length : 0,
    long: { ...long, winRate: long.trades ? long.wins / long.trades * 100 : 0 },
    short: { ...short, winRate: short.trades ? short.wins / short.trades * 100 : 0 },
    topMarkets: [...valid].sort((a, b) => b.netPnl - a.netPnl).slice(0, 10),
    bottomMarkets: [...valid].sort((a, b) => a.netPnl - b.netPnl).slice(0, 10)
  };
}

async function pool(items, fn) {
  let cursor = 0;
  const output = Array(items.length);
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { output[index] = await fn(items[index]); }
      catch (error) { output[index] = { symbol: items[index].symbol, error: String(error) }; }
    }
  }));
  return output;
}

async function main() {
  const instruments = await loadInstruments();
  console.log(`Loading ${DAYS} days of Kraken Futures 15m candles for ${instruments.length} linear perpetuals...`);
  const raw = await pool(instruments, async instrument => {
    const candles = await loadCandles(instrument.symbol);
    if (candles.length < 100) return { symbol: instrument.symbol, error: "Insufficient candles" };
    const atr = atrSeries(candles);
    const htf = htfEmaAt(candles);
    return { symbol: instrument.symbol, variants: VARIANTS.map(v => runVariant(instrument.symbol, candles, atr, htf, v)) };
  });
  const successful = raw.filter(x => x.variants);
  const errors = raw.filter(x => x.error);
  const summaries = VARIANTS.map(v => aggregate(v.id, v.label, successful.flatMap(x => x.variants.filter(y => y && y.symbol).filter(y => {
    const expected = VARIANTS.find(z => z.id === v.id);
    return expected && y.symbol;
  })).filter(y => y && y.symbol).filter(y => y.symbol)));
  // Re-aggregate by stable instrument order; each successful market contains one result per variant.
  const finalSummaries = VARIANTS.map((v, index) => aggregate(v.id, v.label, successful.map(x => x.variants[index])));
  const report = {
    generatedAt: new Date().toISOString(), venue: "Kraken Futures", timeframe: INTERVAL,
    higherTimeframe: "4h EMA50", periodDays: DAYS,
    marketCount: instruments.length, successfulMarkets: successful.length, failedMarkets: errors.length,
    assumptions: {
      initialCapitalPerMarket: INITIAL, notionalAllocationPct: ALLOCATION * 100,
      commissionPctPerSide: FEE * 100, rewardRisk: RR, atrLength: ATR_LEN,
      atrStopMultiplier: ATR_MULT, displacementBodyAtrMultiple: BODY_MULT,
      sweepLookbackBars: SWEEP_LOOKBACK, sweepWindowBars: SWEEP_WINDOW,
      nyWindows: ["10:00-11:00", "14:00-15:00"], timezone: "America/New_York",
      breakevenTrigger: "1R", fill: "signal close, market entry at next candle open",
      ambiguousIntrabarExit: "stop-first; conservative"
    },
    variants: finalSummaries,
    errors
  };
  await fs.mkdir("reports", { recursive: true });
  await fs.writeFile("reports/kraken-quality-variants-180d.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    markets: report.marketCount, successful: report.successfulMarkets, failed: report.failedMarkets,
    comparison: finalSummaries.map(x => ({
      id: x.id, trades: x.trades, winRate: Number(x.winRate.toFixed(2)),
      netPnl: Number(x.netPnl.toFixed(2)), roiPct: Number(x.returnPctOnCombinedInitialCapital.toFixed(2)),
      profitFactorApprox: x.profitFactorApprox === null ? null : Number(x.profitFactorApprox.toFixed(3)),
      longPnl: Number(x.long.netPnl.toFixed(2)), shortPnl: Number(x.short.netPnl.toFixed(2))
    }))
  }, null, 2));
}

main().catch(error => { console.error(error); process.exit(1); });
