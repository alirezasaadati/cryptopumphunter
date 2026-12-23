# Kraken Futures 30-Day Strategy Backtest

Manual GitHub Actions workflow for an independent, research-only long/short test across Kraken Futures linear USD perpetuals.

## Run
GitHub → Actions → **Kraken Futures 30D Strategy Backtest** → Run workflow.
Defaults: 30 days, BTC/ETH/SOL/BNB/XRP/ZEC, 5m/15m/30m/1h/4h/1d.
Results are uploaded as an artifact: summary by symbol/timeframe, aggregated timeframe comparison, trade log, errors and run metadata.

## Safety
- Does not touch or deploy the Cloudflare Worker.
- No API keys, account access, or live orders; market data only.
- Conservative candle-based simulation: next-bar open entries, stop-first when SL and TP occur in the same candle, fees and slippage included.
- 2R target; risk above 4% excluded.
- Signals require SuperTrend direction, Coral-style EMA smoother, FVG/OB context, liquidity sweep, and RSI hidden divergence.

## Research caveats
Coral is implemented as an EMA-based approximation, not a byte-for-byte reproduction of a specific TradingView script. Order Block and liquidity sweep are objective approximations, and hidden divergence uses centered 5-bar pivots (confirmation introduces delay). Funding is not yet included; report results should be treated as an initial prototype, not proof of edge. Review data completeness and error report before interpreting results.
