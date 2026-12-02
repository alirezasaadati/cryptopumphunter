# LuxAlgo MTF S&R confluence research

Isolated research branch: `research/luxalgo-mtf-sr-confluence`.

The backtest uses the public LuxAlgo Support and Resistance Signals MTF concepts (pivot-derived zones; Test, Rejection, and Retest events) with causal, closed-bar confirmation. It is a Python OHLCV port for research, not TradingView runtime parity. Before any production use, compare event timestamps against TradingView exports from the official indicator.

Short: 15m chart with 1h detection timeframe. Long: 45m chart with 4h detection timeframe. SuperTrend ATR 7 x 3; HalfTrend amplitude 2; stop 1.5 x ATR(10); target 3% underlying move.

Variants: Test, Rejection, Retest, Test + Rejection.
