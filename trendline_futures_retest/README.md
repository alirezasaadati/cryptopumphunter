# Kraken Futures Trendline Breakout + Retest (v1)

Signal-only engine for Kraken Futures. It does not submit orders.

## Strategy
1. Determine each contract's 1h direction using EMA20/EMA50 alignment and EMA50 slope over three completed hourly candles.
2. Require the BTC 1h direction to match the contract direction.
3. On 15m, form a descending resistance line from the latest two confirmed swing highs for longs, or an ascending support line from the latest two confirmed swing lows for shorts.
4. Require a closed-candle breakout with ATR displacement, directional body strength, and volume >= 1.2x the preceding 20-candle average.
5. Wait up to 12 15m candles for a retest. Enter only when price touches the line tolerance and closes back on the breakout side with a directional candle.
6. Stop goes beyond the breakout/retest zone by 0.2 ATR. Reject stop distances below 0.25% or above 2.5%.
7. Target is calibrated for approximately +30% net margin return at 10x, assuming 0.04% fee per side and 0.02% slippage per side. Actual fills, funding and liquidation are not modelled.

## Download current high-volume perpetual universe
```bash
pip install pandas numpy requests
python download_kraken_data.py --top 20 --days 60 --out data
```
The downloader calls Kraken's public Futures tickers endpoint, selects perpetual PF_ contracts by 24h quote volume, always includes PF_XBTUSD, and downloads trade candles at 15m and 1h.

**Research caveat:** the universe is selected using today's volume, not historical point-in-time volume. A backtest on this downloaded universe has survivorship/universe-selection bias. Do not treat it as an unbiased historical portfolio test. Kraken's charts endpoint provides OHLC candles; its historical candle window is finite, so the downloader requests bounded chunks.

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
