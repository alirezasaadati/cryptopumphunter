# Kraken Futures Crypto Trendline Breakout + Retest (v1)

Signal-only engine for Kraken Futures. It does not submit orders.

## Strategy
1. Determine each crypto perpetual's 1h direction using EMA20/EMA50 alignment and EMA50 slope over three completed hourly candles. LONG signals are independent of BTC; SHORT signals require BTC's completed 1h trend to also be SHORT.
2. On 15m, form a descending resistance line from the latest two confirmed swing highs for longs, or an ascending support line from the latest two confirmed swing lows for shorts.
3. Require a closed-candle breakout with ATR displacement, directional body strength, and volume >= 1.2x the preceding 20-candle average.
4. Wait up to 12 15m candles for a retest. Enter only when price touches the line tolerance and closes back on the breakout side with a directional candle.
5. Stop goes beyond the breakout/retest zone by 0.2 ATR. Reject stop distances below 0.25% or above 2.5%.
6. Target is calibrated for approximately +30% net margin return at 10x, assuming 0.04% fee per side and 0.02% slippage per side. Actual fills, funding and liquidation are not modelled.

## Download crypto perpetual universe
```bash
pip install pandas numpy requests
python download_kraken_data.py --top 15 --days 30 --out data
```
The downloader selects the top crypto PF_ perpetuals by current 24h quote volume and always includes PF_XBTUSD. The BTC 1h file is used only as a direction gate for SHORT entries. It excludes known commodity contracts and tokenized-equity symbols (the latter use Kraken's x-suffix convention). It downloads 15m and 1h trade candles.

The chart downloader paginates forward from the requested start time because Kraken's chart response is capped at 2,000 candles. It validates that each downloaded timeframe covers at least 95% of the requested candle count; an incomplete symbol fails the workflow instead of silently producing a misleading backtest.

**Research caveat:** the universe is selected using today's volume, not historical point-in-time volume. A backtest on this downloaded universe has survivorship/universe-selection bias. This is a 30-day recent-history test, not a long-term proof of profitability.

## Backtest
```bash
python trendline_retest.py --data-dir data
```
Input CSV columns: `timestamp,open,high,low,close,volume`. Timestamps are UTC candle-open times.

The backtest uses only completed bars, prevents same-symbol overlapping positions, and gives SL precedence if TP and SL are both touched within one 15m candle. Results are per-trade margin returns; they are not compounded account returns. Funding, liquidation, contract multipliers, portfolio margin, and true fill-level slippage are not modelled.

## v1 limits
- This is a first mechanical definition, not a claim of profitability.
- It is a signal/backtest engine only; no Telegram broadcasting or order placement yet.
- Validate on a chronological holdout and with point-in-time universe data before live use.
