# Kraken Futures 30D Current Bot Price Action Backtest

Research-only. This runs the actual pure JS engine in `src/price-action-engine.js` against Kraken Futures historical trade candles. It does not deploy the Cloudflare Worker or submit live orders.

## Symbols
Defaults: DOGE, PEPE, SHIB, ENA, FIL. Kraken Futures instrument IDs are mapped in the script; a missing/unsupported instrument is reported in errors.json rather than silently substituted.

## Method
- Rolling 30-day test window, plus 45 days of warm-up candles for structure/pivots.
- 15m signal decision on completed candle, using completed 1H and 4H candles; engine uses its own 15m trigger/1h structure/4h context.
- Entry simulated at next 15m candle open, with configurable slippage (default 0.02% per side).
- Stop and target1 (engine's 1.5R target) from signal plan; conservative stop-first if both hit in one candle.
- 0.05% fee per side, no funding cost included.
- BTC directional regime gate approximated from closed BTC 4H structure, falling back to 1H; production's persisted regime transitions/15m confirmations are not fully reproduced.
- One position per asset at a time; a new signal is ignored until current trade exits.
- No lookahead for candles: each signal sees only completed candles. Engine itself evaluates recent swing structures and closed 15m patterns.

## Important
This is a research approximation of the signal engine, not a byte-for-byte replay of all Worker orchestration, LBank execution, Telegram publishing, funding, or real fill behavior. Kraken candles are the test data, while production execution venue is LBank. Review errors.json and trade log before drawing conclusions.
