# FVG / iFVG / Breakaway Gap Research Engine

Read-only research and historical replay scaffold. This package is isolated under `research/`; it is not imported by the production bot and has no order-placement code.

## Data source

Bitunix Futures public Kline endpoint:

`GET https://fapi.bitunix.com/api/v1/futures/market/kline`

Parameters: `symbol`, `interval`, `endTime` (exclusive, candle-open timestamp in ms), `limit` (max 200), and optional `type=LAST_PRICE|MARK_PRICE`.

The endpoint returns closed candles only. The analyzer uses only candles whose open time is earlier than the signal timestamp, preventing look-ahead bias.

## Run

```bash
npm run analyze
```

Optional environment variables:
- `BITUNIX_BASE_URL` (default: https://fapi.bitunix.com)
- `KLINE_TYPE` (default: LAST_PRICE)

The first pass records the signal-time market context on 1m/5m/15m/1h, detects candidate FVG/iFVG and displacement-breakout features, and writes a JSON report to `reports/`.

## Pattern definitions (research hypotheses, not established channel rules)

- FVG: three-candle imbalance; bullish when candle 3 low > candle 1 high, bearish when candle 3 high < candle 1 low.
- iFVG: a prior FVG invalidated by a close through its far boundary; a subsequent return into the zone is flagged as a possible polarity-flip retest.
- Breakaway/displacement: crypto trades continuously, so literal session gaps are uncommon. The prototype instead flags a wide-range candle (range >= 1.5x prior 20-bar median range) that closes beyond the preceding 20-bar range.

These are diagnostic features. No feature is treated as the channel's proven entry rule until multiple wins and losses support it.

## Known limitations

- The five supplied signals are a tiny, winner-biased sample and the user-reported outcomes are not independently verified.
- Exchange/source is believed to be Bitunix Futures but is not confirmed.
- Contract availability and symbol naming are validated at runtime; unsupported symbols are reported, not silently substituted.
- Entry/TP/SL outcome replay requires sufficiently granular post-signal candles. This first pass focuses on pre-signal feature reconstruction.
