# Price Action entry research (isolated)

This experiment replays the **live** `src/price-action-engine.js` against historical OHLCV data. It does not import or modify the Worker runtime, make network calls, or place orders.

## Data layout

Provide one directory per symbol, each containing closed-candle CSVs:

```
DATA/
  BTCUSDT/
    15m.csv
    1h.csv
    4h.csv
  ETHUSDT/
    15m.csv
    1h.csv
    4h.csv
```

Required columns: `timestamp,open,high,low,close`; optional `volume`. Timestamps are candle-open Unix milliseconds (seconds also accepted) or ISO-8601. Data must be chronological; malformed rows are discarded.

## Run

```sh
node research/price-action-entry/backtest.mjs /path/to/DATA [/path/to/OUTPUT]
```

Optional execution-cost environment variables:
- `FEE_BPS_PER_SIDE` (default 5)
- `SLIPPAGE_BPS` (default 2)

## Compared entry models

- `market`: first next-15m candle open after signal.
- `pullback_025_atr`: limit at 0.25 × ATR(14) better than signal entry.
- `pullback_05_atr`: limit at 0.5 × ATR(14) better than signal entry.
- `structure_retest`: limit at the strategy's explicit structural level, otherwise 0.25 ATR fallback.

Limit orders expire after four 15m bars. A filled trade retains the engine's structural stop; all three targets are recalculated from the simulated fill using the original 1.5R / 2.2R / 3R multiples. Maximum holding time is 96 bars.

## Conservative assumptions and limitations

- The engine is evaluated only with candles closed by the decision time; execution begins on a later candle.
- If stop and target are both touched in one candle, stop wins (conservative OHLC-only assumption).
- Fees and slippage are configurable approximations, not exchange-specific historical fills.
- This is a first-pass research harness. Before trusting results, validate the data source, funding costs, contract tick/lot rules, mark-vs-last price behavior, and intrabar ordering using finer-resolution data.
- The script records no-fill opportunities separately; win rate and expectancy are calculated only for filled trades.
- This harness intentionally does not alter `src/`, the live Worker, or PR #209.
