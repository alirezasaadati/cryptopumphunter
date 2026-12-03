# BTC-regime 1m scalp engine — research branch

This branch is isolated from production. It does not change the Cloudflare Worker, secrets, bindings, cron, or live alert behavior.

## Pipeline
1. BTC regime: 15m EMA50/EMA200 structure and EMA50 slope, confirmed by 5m EMA20 direction/slope.
2. Altcoin alignment: symbol 15m EMA20/EMA50 structure and 5m EMA20 confirmation must match BTC.
3. 1m entry: recent EMA20 pullback (within 0.25 ATR), directional close breaking the prior candle extreme, fill at the next candle open.
4. Risk: recent 8-bar extreme with 0.1 ATR buffer; reject risk below 0.3 ATR or above 1.5 ATR.
5. Exit: stop, target (initially 1.2R), or time exit (initially 5 one-minute bars). If stop and target touch in one candle, stop wins.
6. Net results deduct taker fee and 0.03% slippage per side (fee fallback 0.04%).

## No-lookahead rules
- Only fully closed 15m, 5m, and 1m candles are inputs.
- The signal is evaluated at the close of the confirmation 1m candle; fill is the next 1m candle open.
- Higher-timeframe indices must be the latest candle whose close time is at or before the 1m decision time.
- Open positions are managed on subsequent closed 1m candles.

## Research plan
Run 30 days over 15 active crypto USDT perpetuals ranked by 24h USDT turnover at the test snapshot. Compare holding windows 3/5/8 bars and target R 0.8/1.0/1.2/1.5. Report long/short separately, net R, expectancy, profit factor, max drawdown in R, trade count, time exits, and symbol errors. Do not select parameters using the final holdout period; split the 30 days chronologically into 20-day development and 10-day holdout.

This is research code only. No live orders or production deployment.
