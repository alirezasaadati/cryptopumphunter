# XAUT/USD Price Action Long Engine — isolated Kraken backtest

This is an isolated research workflow. It does not import, modify, or deploy the Telegram bot.

## Run
GitHub → Actions → **XAUT Price Action Long Engine Backtest** → Run workflow.

## Data
The runner first downloads Kraken's quarterly OHLCVT archives from
`https://assets.kraken.com/marketing/institutions/` for XAUTUSD 1-minute candles from 2025 Q3 onward. If no archive files are available, it falls back to Kraken's public OHLC endpoint and clearly marks the output LIMITED (the endpoint is capped at 720 candles).

## Strategy parameters copied from the supplied Pine v5
EMA 50; 4h EMA 50 trend confirmation; pivot 5; support tolerance 0.6 ATR; bullish engulfing and bullish pin bar (lower wick > 2x body); ATR 14; SL = min(current low, previous low) - 1.2 ATR; TP = 2R; RSI < 75; ATR > SMA20(ATR)*0.5; UTC sessions 08:00–16:00 and 13:00–21:00.

The chart timeframe is not specified by the Pine source, so the workflow evaluates every Kraken-supported interval listed in the report (1m, 5m, 15m, 1h, 4h, 12h, 1d). HTF values are aligned only after the 4h candle closes. No fee or slippage is added because the indicator does not define either. Signals are evaluated independently, so trades may overlap. When SL and TP are both touched in one candle, SL is counted first.

Artifacts: JSON summary and per-timeframe CSV trade ledgers.
