# Toobit Paper Trading Engine (experimental)

This is an isolated, simulation-only execution layer for the five-analyst XAUT/Toobit research branch.

## Safety boundary

- `mode` is hard-locked to `paper`; any other mode throws.
- Leverage is capped at the previously selected 10x.
- No API key, wallet, signing, account, order-placement, cancel-order, or withdrawal code exists here.
- The only Toobit network helper calls the public `GET /api/v1/exchangeInfo` metadata endpoint.
- The engine simulates fills from supplied OHLC candles; it does not connect to the Toobit Demo UI.
- This is not a live trading bot and it cannot guarantee profits.

## Initial configuration

Defaults: $100 virtual balance, 10x leverage, 1% equity risk per trade, 3% daily loss stop, at most 3 concurrent positions, 80% maximum margin usage, 0.05% fee per side, and 0.02% slippage per side. These are paper assumptions and can be changed for research.

Each decision is entered at the next candle open with a valid stop. Half the position closes at 1.5R; the remainder closes at 2.5R. After TP1, the remaining stop moves to breakeven. If a candle touches both stop and target, the simulator conservatively assumes the stop happened first.

## Integration contract

For each symbol, pass each newly closed candle and an optional ensemble decision:

```js
engine.onClosedCandle({
  symbol: "BTC-SWAP-USDT",
  candle: { time, open, high, low, close },
  decision: { decision: "LONG", decisionScore: 78, vetoed: false, stop: 65000 }
});
```

The ensemble must supply the stop calculated by its strategy. `NO_TRADE`, a veto, or a score below 72 does not open a position.

Run tests with:

```sh
node --test scripts/toobit-paper-engine.test.mjs
```

Before any real exchange integration is considered, paper results must be independently audited and a separate explicitly approved execution design would be required.


## Scheduled operation and durable recovery

The experimental Worker branch enables `TOOBIT_PAPER_ENABLED=true` and uses the repository's existing five-minute Cron trigger. The paper cycle:

1. Acquires a Durable Object lock so overlapping Cron events cannot update the same portfolio concurrently.
2. Discovers active linear USDT-M contracts from public `exchangeInfo`.
3. Reads closed 15m, 1h, and 4h candles from public market-data endpoints.
4. Evaluates the existing five-analyst ensemble and simulates entries/exits only on closed candles.
5. Saves the portfolio, open positions, closed-trade history, and per-symbol candle checkpoints in the existing SQLite-backed Durable Object.
6. Writes a compact latest-cycle report and retains the last 100 reports.

After a Worker restart, the next scheduled cycle reloads the persisted state and continues from the saved candle checkpoints. A read-only report endpoint is available at `GET /paper/report`; it requires the existing setup authorization and does not expose account credentials.

## Important deployment boundary

These changes are committed only to `experiment/xaut-orderblock-engine-v1`. They have not been deployed to Cloudflare. Deploying this branch is a separate action and will start the scheduled paper scanner; it will not place Toobit orders or touch a real account.
