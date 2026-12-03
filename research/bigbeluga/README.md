# BigBeluga indicator research branch

This directory is an isolated research/backtest package. It is not imported by the production Worker, has no Cloudflare bindings, no Telegram credentials, no scheduled trigger, and cannot issue alerts or orders.

## Indicators and attribution

- Trend Filter (2-pole) [BigBeluga] — https://www.tradingview.com/script/lOm2gFyk-Trend-Filter-2-pole-BigBeluga/
- Kalman Trend Levels [BigBeluga] — https://www.tradingview.com/script/DZo2pzhg-Kalman-Trend-Levels-BigBeluga/
- Attribution: © BigBeluga. The source copies reviewed identify CC BY-NC-SA 4.0; this is a non-commercial research implementation and must retain attribution and ShareAlike terms if distributed as a derivative. Review current TradingView House Rules and license before commercial or production use.
- Calculations are adapted from published indicator mathematics, not copied Pine source.

## Strategies compared

Five strategy buckets are evaluated:
1. baseline: current KST + EMA200 1H cross rules.
2. trendFilter: Trend Filter 2-pole; rising/falling count reaches published default threshold (5).
3. kalman: short Kalman (50) crosses long Kalman (150).
4. newPair: a new Trend Filter trigger or Kalman crossover, confirmed by the other indicator's direction.
5. combined: baseline KST + EMA200 trigger, confirmed by both BigBeluga trend states.

Signals are evaluated only after a 1h candle closes. The first 300 bars are warm-up only, matching the production scanner's 300-candle input window. Default indicator parameters match published defaults. KST EMA200 is recomputed from the same rolling 300-candle window as the live engine.

## Execution and risk assumptions

- All strategies use the same risk model: latest confirmed 2-left/2-right swing, 1R target.
- To avoid optimistic same-close fills, entry is the next candle open after the closed-candle signal.
- Stop is evaluated before target if both are touched in one candle.
- Unclosed trades at the end of the dataset are excluded.
- Default cost assumption: 0.04% taker fee + 0.02% slippage per side. Override with FEE_RATE and SLIPPAGE_RATE.
- Maximum holding window: 240 bars (10 days), configurable with MAX_HOLD_BARS.
- Funding payments, liquidation, spread dynamics, and market impact beyond fixed slippage are not modeled.
- Results include a chronological 70% in-sample / 30% out-of-sample split. The aggregate max drawdown is a trade-sequence R drawdown, not a fully capital-constrained portfolio simulation.
- No liquidity/turnover filter is applied. Universe is all online, active LBank linear USDT instruments, including TradFi instruments if listed in that contract category.
- No Kraken source is used.

## Data

LBank public futures Kline API: https://www.lbank.com/apidocs/api-reference/market-data/get-klines/
The downloader uses 1h bars, pages up to 1000 candles per request, and retains only closed bars. Default history is 180 days. It uses a 150ms request gap against the documented 10 requests/second/IP limit.

## Run locally (Node.js 20+)

From repository root:

    node research/bigbeluga/fetch-lbank.mjs
    node --test research/bigbeluga/indicators.test.mjs
    node research/bigbeluga/run.mjs

Optional environment variables: DAYS=180, REQUEST_GAP_MS=150, FEE_RATE=0.0004, SLIPPAGE_RATE=0.0002, MAX_HOLD_BARS=240.

Outputs: universe.json, one candle JSON per symbol, download-report.json, backtest-summary.json, and trades.csv inside research/bigbeluga/data/.

## Interpretation

Compare net R, win rate, profit factor, max drawdown in R, trade count, and average R. A strategy with very few trades or strong in-sample results should not be promoted without separate out-of-sample and walk-forward review. No result from this branch changes production settings.