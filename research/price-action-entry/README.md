# Price Action entry research (isolated)

This experiment replays the **live** `src/price-action-engine.js` against historical Kraken Futures OHLC candles. It does not import or modify the Worker runtime, use credentials, or place orders.

## Historical data source

The downloader uses Kraken Futures public chart candles for linear USD perpetual contracts:

- BTCUSDT research alias → `PF_XBTUSD`
- ETHUSDT research alias → `PF_ETHUSD`
- SOLUSDT research alias → `PF_SOLUSD`

It requests mark-price candles for signal generation (15m, 1h, 4h) and trade-price candles for simulated execution (15m). The mark/trade 15m series are intersected by timestamp so the replay compares the same candle windows. Only closed, structurally valid candles are written. A minimum coverage check fails closed rather than generating a misleading partial backtest.

```sh
node research/price-action-entry/download-kraken-futures.mjs ./pa-data BTCUSDT,ETHUSDT,SOLUSDT 30
```

Files per research symbol:
- `15m-signal.csv`: mark-price candles used by the live signal engine.
- `1h.csv`, `4h.csv`: mark-price candles used by the live signal engine.
- `15m.csv`: trade-price candles used for simulated execution and fills.

Timestamps are candle-open Unix milliseconds. Kraken contracts are USD-quoted; the existing USDT research aliases are retained only as folder/engine identifiers.

## Run replay

```sh
node research/price-action-entry/backtest.mjs ./pa-data [./pa-results]
```

Optional execution-cost environment variables:
- `FEE_BPS_PER_SIDE` (default 5)
- `SLIPPAGE_BPS` (default 2)

## Compared entry models

- `market`: first next-15m trade candle open after signal.
- `pullback_025_atr`: limit at 0.25 × ATR(14) better than signal entry.
- `pullback_05_atr`: limit at 0.5 × ATR(14) better than signal entry.
- `structure_retest`: limit at the strategy's explicit structural level. Signals without an explicit level are marked not-applicable; they are not silently replaced with an ATR pullback.

Limit orders expire after four 15m bars. A filled trade retains the engine's structural stop; all three targets are recalculated from the simulated fill using 1.5R / 2.2R / 3R. Maximum holding time is 96 bars.

## Conservative assumptions and limitations

- The engine is evaluated only with closed mark-price candles; execution begins on a later trade-price candle.
- If stop and target are both touched in one candle, stop wins (conservative OHLC-only assumption).
- Limit fills are modeled at the limit price plus adverse slippage; queue position, partial fills, spread, funding, liquidation, and exchange-specific tick/lot constraints are not yet modeled.
- Fees and slippage are configurable approximations, not historical exchange fills.
- Kraken candles are USD-margined futures data; the engine's symbol labels remain BTCUSDT/ETHUSDT/SOLUSDT for compatibility. Prices are not converted from USD to USDT.
- This is a research approximation. Do not treat it as proof of live profitability.
- The script records no-fill opportunities separately; win rate and expectancy are calculated only for filled trades.
- This harness intentionally does not alter `src/`, the live Worker, or PR #209.

## Workflow

GitHub Actions validates the scripts, downloads 30 days of Kraken Futures candles, and replays all four entry models. The workflow path filter includes the research pipeline itself.
