# Standalone LuxAlgo Support and Resistance MTF research

Independent research branch; production `main` is not modified. No SuperTrend, HalfTrend, RSI, MACD, BTC-direction or external signal filters are used.

- Universe: BTC + current top 15 Kraken Futures USD-quoted crypto perpetuals by 24h quote volume. Tokenized equities (e.g. NVDAx/MSTRx), commodities, fiat and indices are excluded.
- Native 1m OHLCV; chart timeframes: 1m, 3m, 5m, 15m, 30m, 45m, 1h.
- Higher-timeframe S&R mapping: 1m→5m, 3m→15m, 5m→15m, 15m→1h, 30m→2h, 45m→3h, 1h→4h.
- Higher-timeframe event is only available on the first chart bar at or after the higher-timeframe candle close (no look-ahead).
- Events: Breakout, Test, Retest, Rejection, and ALL; each evaluated separately.
- TP/SL grid: symmetric 0.5%, 1%, 1.5%, 2%, 3%; entry next chart candle open; stop-first on same-candle collision; opposing same-bar signals skipped.
- Partial summary/trade files are written after every chart timeframe.

IMPORTANT: the engine is a causal OHLCV reconstruction of published LuxAlgo S&R event concepts, not the official TradingView Pine runtime. Exact timestamp parity is not verified; compare against official LuxAlgo alerts/exports before treating results as exact indicator performance. No fees, funding, spread, slippage or liquidation model; current-volume universe introduces survivorship bias.
