# Standalone LuxAlgo Support and Resistance MTF research

Independent research branch; production `main` is not modified. No SuperTrend, HalfTrend, RSI, MACD, BTC-direction or external signal filters are used.

## Timeframe-specific event permissions

- 5m chart: **Breakout only**.
- 45m chart: **Breakout only**.
- 15m chart: **Retest and Rejection only**.
- 30m chart: **Retest and Rejection only**.
- All other event types are suppressed before trade simulation. `ALL` aggregates only the event types permitted for that timeframe.
- Only these four chart timeframes are included in this restricted experiment.

## Data and execution

- Universe: BTC + current top 15 Kraken Futures USD-quoted crypto perpetuals by 24h quote volume. Tokenized equities (e.g. NVDAx/MSTRx), commodities, fiat and indices are excluded.
- Native 1m OHLCV; chart timeframes: 5m, 15m, 30m, 45m.
- Higher-timeframe S&R mapping: 5m→15m, 15m→1h, 30m→2h, 45m→3h.
- Higher-timeframe event is only available on the first chart bar at or after the higher-timeframe candle close (no look-ahead).
- TP/SL grid: symmetric 0.5%, 1%, 1.5%, 2%, 3%; entry next chart candle open; stop-first on same-candle collision; opposing same-bar signals skipped.
- Partial summary/trade files are written after every chart timeframe.

IMPORTANT: the engine is a causal OHLCV reconstruction of published LuxAlgo S&R event concepts, not the official TradingView Pine runtime. Exact timestamp parity is not verified; compare against official LuxAlgo alerts/exports before treating results as exact indicator performance. No fees, funding, spread, slippage or liquidation model; current-volume universe introduces survivorship bias.
