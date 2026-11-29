# FVG / iFVG / Breakaway Gap Research Engine

Read-only research and historical replay scaffold. This package is isolated under `research/`; it is not imported by the production bot and has no order-placement code.

## Data source

Kraken Futures public market data:
- Instrument discovery: `GET https://futures.kraken.com/derivatives/api/v3/instruments`
- Historical candles: `GET https://futures.kraken.com/api/charts/v1/{tick_type}/{symbol}/{resolution}`

The candle endpoint supports `trade`, `mark`, and `spot` tick types; resolutions used here are `1m`, `5m`, `15m`, and `1h`. The analyzer uses Kraken Futures instruments only and resolves a signal's base asset against the public tradeable instrument list. It does not silently substitute a different token or exchange. If a symbol has no exact base-asset match, or multiple matches cannot be disambiguated, that signal is reported as unsupported/ambiguous.

Kraken candle timestamps are candle OPEN times in milliseconds. The analyzer excludes any candle whose close time is later than the signal timestamp, preventing look-ahead bias.

## Run

```bash
npm run analyze
```

Optional environment variables:
- `KRAKEN_FUTURES_BASE_URL` (default: `https://futures.kraken.com`)
- `KRAKEN_TICK_TYPE` (default: `trade`; supported chart tick types include `trade`, `mark`, and `spot`)
- `KRAKEN_SYMBOL_MAP` (optional JSON object to resolve ambiguous/unusual contract names, e.g. `{"TAGUSDT":"PF_TAGUSD"}`)

The first pass records signal-time market context on 1m/5m/15m/1h, detects candidate FVG/iFVG and displacement-breakout features, and writes a JSON report to `reports/`.

## Pattern definitions (research hypotheses, not established channel rules)

- FVG: three-candle imbalance; bullish when candle 3 low > candle 1 high, bearish when candle 3 high < candle 1 low.
- iFVG: a prior FVG invalidated by a close through its far boundary; a subsequent return into the zone is flagged as a possible polarity-flip retest.
- Breakaway/displacement: crypto trades continuously, so literal session gaps are uncommon. The prototype instead flags a wide-range candle (range >= 1.5x prior 20-bar median range) that closes beyond the preceding 20-bar range.

These are diagnostic features. No feature is treated as the channel's proven entry rule until multiple wins and losses support it.

## Known limitations

- The five supplied signals are a tiny, winner-biased sample and the user-reported outcomes are not independently verified.
- Kraken Futures is the selected data venue for this experiment; it may not be the venue that generated the original signals. A Kraken chart can reconstruct Kraken's market state, not prove the original signal provider used Kraken.
- A signal's USDT quote is not assumed to be identical to a Kraken USD contract. Contract matching is based on the base asset; any USD/USDT basis difference must be considered when comparing exact entry/target prices.
- Entry/TP/SL outcome replay requires sufficiently granular post-signal candles. This first pass focuses on pre-signal feature reconstruction.
