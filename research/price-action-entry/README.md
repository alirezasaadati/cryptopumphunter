# Price Action entry research (isolated)

This experiment replays the **live** `src/price-action-engine.js` against historical LBank linear-perpetual OHLCV. It does not import or modify the Worker runtime, use credentials, or place orders.

## Download historical data

The public LBank Kline endpoint supports `startTime`, `endTime`, and up to 1,000 candles per request. The downloader paginates through the requested period.

```sh
node research/price-action-entry/download-lbank.mjs ./pa-data BTCUSDT,ETHUSDT,SOLUSDT 30
```

The downloader creates these files for each symbol:

- `15m-signal.csv`: mark-price candles used by the live signal engine.
- `1h.csv`, `4h.csv`: mark-price candles used by the live signal engine.
- `15m.csv`: market-price candles used for simulated execution and fills.

The mark and market 15m series must have matching timestamps. Timestamps are candle-open Unix milliseconds. Only closed, structurally valid candles are written.

## Run replay

```sh
node research/price-action-entry/backtest.mjs ./pa-data [./pa-results]
```

Optional execution-cost environment variables:
- `FEE_BPS_PER_SIDE` (default 5)
- `SLIPPAGE_BPS` (default 2)

## Compared entry models

- `market`: first next-15m market candle open after signal.
- `pullback_025_atr`: limit at 0.25 × ATR(14) better than signal entry.
- `pullback_05_atr`: limit at 0.5 × ATR(14) better than signal entry.
- `structure_retest`: limit at the strategy's explicit structural level. Signals without an explicit level are marked not-applicable; they are not silently replaced with an ATR pullback.

Limit orders expire after four 15m bars. A filled trade retains the engine's structural stop; all three targets are recalculated from the simulated fill using 1.5R / 2.2R / 3R. Maximum holding time is 96 bars.

## Conservative assumptions and limitations

- The engine is evaluated only with closed mark-price candles; execution begins on a later market-price candle.
- If stop and target are both touched in one candle, stop wins (conservative OHLC-only assumption).
- Limit fills are modeled at the limit price plus adverse slippage; queue position, partial fills, spread, funding, liquidation, and exchange-specific tick/lot constraints are not yet modeled.
- Fees and slippage are configurable approximations, not historical exchange fills.
- This is a research approximation. Do not treat it as proof of live profitability.
- The script records no-fill opportunities separately; win rate and expectancy are calculated only for filled trades.
- This harness intentionally does not alter `src/`, the live Worker, or PR #209.

## Workflow status

The GitHub Actions workflow runs both validation and historical replay. The workflow file itself is included in the push path filter so changes to the research pipeline trigger a fresh run.
