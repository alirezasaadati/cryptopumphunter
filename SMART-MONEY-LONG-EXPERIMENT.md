# Smart Money Long — experimental only

This branch contains an isolated long-only strategy module. It is not imported by the live Worker and cannot publish Telegram signals.

## Sequence
1. 4H bullish HH/HL structure (mandatory).
2. Daily HH/HL contributes score; bearish daily structure requires a very high score.
3. 15M sell-side liquidity sweep: price trades below a previously confirmed swing low and closes back above it.
4. Bullish CHoCH with displacement.
5. Bullish FVG and subsequent bullish retest.
6. Volume and derivatives confirmations contribute score but do not independently create a setup.
7. Stop below the sweep low; targets at 2R and 3R.

## Initial score
4H trend 20, daily trend 10, sweep 20, CHoCH/displacement 20, FVG retest 15, volume 10, derivatives 5. Minimum 80. 4H trend, sweep, CHoCH, FVG and retest are mandatory.

## Backtest protocol
Use only closed candles and next-bar execution. Charge fees and slippage. If stop and target are both touched in one candle, count the stop first. No look-ahead: pivots are only usable after their right-side confirmation candles close.

No live signal integration or deployment is included in this branch.
