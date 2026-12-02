# Standalone LuxAlgo Support and Resistance Signals MTF research

This branch contains a separate research engine. It does not import or call the SuperTrend/HalfTrend engine and has no RSI, MACD, BTC trend, or external signal filters.

- Kraken Futures perpetual universe: BTC + current top 15 crypto perpetuals by 24h quote volume.
- Native 1m OHLCV download; UTC resampling to 1m, 3m, 5m, 15m, 30m, 45m and 1h.
- LuxAlgo-style events measured separately: Breakout, Test, Retest, Rejection, plus all events combined.
- Detection timeframe set to Chart for each timeframe test, detection length 15.
- Accuracy measured over a symmetric TP/SL grid: 0.5%, 1%, 1.5%, 2%, 3% underlying price movement.
- Signal confirmed at candle close; entry at next candle open; same-candle TP/SL collision resolves as stop first.

IMPORTANT: this is a causal OHLCV research implementation of the published LuxAlgo event definitions, not the official TradingView Pine runtime. Exact parity requires comparing event timestamps with official indicator alerts/exports. No trading fees, funding, spread, slippage or liquidation are modeled.
