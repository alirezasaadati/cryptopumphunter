import test from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine, discoverToobitTradableFutures } from "../experimental/toobit-paper-engine.mjs";
import { fetchToobitCandles, XautFiveAnalystPaperTrader } from "../experimental/toobit-five-analyst-paper-runner.mjs";

const candle = (time, open, high, low, close) => ({ time, open, high, low, close });
const signal = (decision, stop, score = 90) => ({ decision, stop, decisionScore: score, vetoed: false });

test("safety lock rejects live mode and leverage above 10x", () => {
  assert.throws(() => new PaperTradingEngine({ mode: "live" }), /only mode='paper'/);
  assert.throws(() => new PaperTradingEngine({ leverage: 20 }), /cannot exceed/);
});

test("opens paper position, takes partial TP1, then closes TP2", () => {
  const engine = new PaperTradingEngine({ initialBalance: 1000, feePerSide: 0, slippagePerSide: 0 });
  engine.onClosedCandle({ symbol: "BTC-SWAP-USDT", candle: candle(Date.UTC(2026,0,1), 100, 100.5, 99.5, 100), decision: signal("LONG", 99) });
  assert.equal(engine.summary.openPositions, 1);
  const p = engine.positions.get("BTC-SWAP-USDT");
  assert.equal(p.target1, 101.5);
  assert.equal(p.target2, 102.5);
  engine.onClosedCandle({ symbol: "BTC-SWAP-USDT", candle: candle(Date.UTC(2026,0,1,0,15), 100, 101.6, 99.8, 101.2) });
  assert.equal(engine.positions.get("BTC-SWAP-USDT").target1Hit, true);
  assert.equal(engine.positions.get("BTC-SWAP-USDT").stop, 100);
  engine.onClosedCandle({ symbol: "BTC-SWAP-USDT", candle: candle(Date.UTC(2026,0,1,0,30), 101.2, 102.6, 100.8, 102.4) });
  assert.equal(engine.summary.openPositions, 0);
  assert.equal(engine.summary.closedTrades, 1);
  assert.ok(engine.summary.netPnl > 0);
});

test("stop is prioritized when stop and target are touched in one candle", () => {
  const engine = new PaperTradingEngine({ initialBalance: 1000, feePerSide: 0, slippagePerSide: 0 });
  engine.onClosedCandle({ symbol: "ETH-SWAP-USDT", candle: candle(Date.UTC(2026,0,2), 100, 102, 98, 100), decision: signal("LONG", 99) });
  assert.equal(engine.summary.openPositions, 0);
  assert.equal(engine.closedTrades[0].reason, "STOP");
  assert.ok(engine.summary.balance < 1000);
});

test("Toobit universe discovery uses public exchangeInfo and only TRADING futures", async () => {
  let requested = "";
  const fetchMock = async url => {
    requested = url;
    return { ok: true, json: async () => ({ contracts: [
      { symbol: "BTC-SWAP-USDT", status: "TRADING", type: "FUTURE", inverse: false, quoteAsset: "USDT" },
      { symbol: "BTC-SWAP", status: "TRADING", type: "FUTURE", inverse: true, quoteAsset: "BTC" },
      { symbol: "OLD-SWAP-USDT", status: "OFFLINE", type: "FUTURE" },
      { symbol: "SPOTONLY", status: "TRADING", type: "SPOT" },
    ] }) };
  };
  const symbols = await discoverToobitTradableFutures(fetchMock);
  assert.match(requested, /exchangeInfo/);
  assert.deepEqual(symbols.map(x => x.symbol), ["BTC-SWAP-USDT"]);
});

test("Toobit candle adapter parses closed public OHLCV candles", async () => {
  let called = "";
  const fetchMock = async url => {
    called = String(url);
    return { ok: true, json: async () => [
      [Date.UTC(2026,0,1), "100", "102", "99", "101", "50"],
      [Date.UTC(2026,0,1,0,15), "101", "103", "100", "102", "60"],
    ] };
  };
  const rows = await fetchToobitCandles("BTC-SWAP-USDT", "15m", 100, fetchMock, Date.UTC(2026,0,1,0,20));
  assert.match(called, /quote\/v1\/klines/);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].close, 101);
});

test("paper runner cannot be switched to live mode", () => {
  assert.throws(() => new XautFiveAnalystPaperTrader({ mode: "live" }), /only mode='paper'/);
});

test("does not reopen a position on the same candle that closed it", () => {
  const engine = new PaperTradingEngine({ initialBalance: 1000, feePerSide: 0, slippagePerSide: 0 });
  engine.onClosedCandle({ symbol: "SOL-SWAP-USDT", candle: candle(Date.UTC(2026,0,3), 100, 100.5, 99.5, 100), decision: signal("LONG", 99) });
  engine.onClosedCandle({ symbol: "SOL-SWAP-USDT", candle: candle(Date.UTC(2026,0,3,0,15), 100, 102, 98, 100), decision: signal("LONG", 99) });
  assert.equal(engine.summary.openPositions, 0);
  assert.equal(engine.summary.closedTrades, 1);
});

test("paper state survives export and restore, including open positions", () => {
  const original = new PaperTradingEngine({ initialBalance: 1000, feePerSide: 0, slippagePerSide: 0 });
  original.onClosedCandle({ symbol: "BTC-SWAP-USDT", candle: candle(Date.UTC(2026,0,4), 100, 100.5, 99.5, 100), decision: signal("LONG", 99) });
  const snapshot = original.exportState();
  const restored = new PaperTradingEngine({ initialBalance: 1000, feePerSide: 0, slippagePerSide: 0 }).restoreState(snapshot);
  assert.equal(restored.summary.openPositions, 1);
  assert.equal(restored.positions.get("BTC-SWAP-USDT").entry, 100);
  assert.equal(restored.summary.balance, original.summary.balance);
});

test("paper runner restores its per-symbol checkpoint", () => {
  const first = new XautFiveAnalystPaperTrader();
  const snap = first.snapshot();
  snap.lastProcessed = [["BTC-SWAP-USDT", 123456789]];
  const second = new XautFiveAnalystPaperTrader().restore(snap);
  assert.equal(second.lastProcessed.get("BTC-SWAP-USDT"), 123456789);
});
