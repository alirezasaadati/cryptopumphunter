# AMD + FVG independent research engine

This directory is research-only. It is not imported by the Cloudflare Worker and does not alter live signal generation.

## Source-derived pattern and implementation boundary

The supplied 10.8-second vertical video visually shows two examples:
- bullish: a compact range, a downside sweep/rejection, then an upside expansion;
- bearish: a compact range, an upside sweep/rejection, then a downside expansion.

The video does not state exact numeric thresholds, timeframes, execution rules, or a risk/reward rule. Those items below are explicit test hypotheses, not claims about the video's author's exact method.

## Initial test specification

- Venue/data: Kraken Futures perpetual contracts only; trade-price candles.
- Entry timeframe: 15m.
- Context/confirmation timeframe: 1h, using only fully closed 1h candles.
- Directions: independent LONG and SHORT results, plus combined.
- Pattern sequence must be chronological: accumulation range -> sweep beyond one range edge and close back inside -> displacement/MSS -> FVG -> first later retest.
- LONG: sweep below range low, reclaim, bullish displacement and bullish FVG; enter on first retest.
- SHORT: sweep above range high, reclaim, bearish displacement and bearish FVG; enter on first retest.
- Stop: beyond manipulation extreme plus a volatility buffer.
- Target: opposing liquidity / range boundary. Reject a trade if the available target is less than 1.5R.
- Execution: no same-bar lookahead; signal after candle close, entry no earlier than the next candle. If stop and target are both touched in one candle, count stop first (conservative).
- No leverage-based PnL assumptions in the first signal-quality report. Report R-multiples; provide a separate illustrative equity curve only if requested.
- Include trading fees and a configurable slippage assumption. Funding is reported as unavailable unless historical funding data is fetched and aligned.

## Backtest periods and universe

Run 60d, 90d, 180d and 365d windows where candle history exists. Universe is Kraken Futures tradeable perpetuals, filtered to USD-quoted contracts and ranked by historical trailing 24h quote volume at each signal timestamp when enough candle history exists. Do not use today's ticker ranking as if it were historically known. Record symbols omitted for missing/insufficient history.

## Required report

For each period and direction: candidate setups, qualified signals, filled entries, wins, stops, timeouts, win rate, expectancy (R), profit factor, average win/loss (R), max drawdown (R), median holding time, fees/slippage assumptions, per-symbol breakdown, and rejection counts by stage. Include raw trade ledger and data coverage metadata.

## Validation safeguards

- No future candles in accumulation, sweep, MSS, FVG, universe ranking, or target calculations.
- 1h context is joined only after its close.
- FVG retest cannot fill on the candle that created the FVG.
- One open trade per symbol at a time for the baseline.
- Same-bar stop/target ambiguity resolves against the strategy.
- Report long and short separately to expose directional/regime asymmetry.
- Keep parameters fixed for the first baseline; tune only in a later, separate experiment with a held-out period.

## Kraken API notes

Kraken Futures exposes public instrument/ticker endpoints and chart candles with trade/mark/spot tick types. Historical candle requests should be paginated by time and validated for gaps/duplicates. See:
- https://docs.kraken.com/api/docs/futures-api/charts/candles
- https://docs.kraken.com/api/docs/futures-api/trading/get-instruments
- https://docs.kraken.com/api/docs/futures-api/trading/get-tickers

## Current implementation status and known limitations

The first code pass now includes:
- independent LONG/SHORT detector and candle-level simulator in `engine.mjs`;
- public Kraken Futures instruments and trade-candle downloader in `kraken-data.mjs`;
- command-line runner in `run.mjs`;
- unit tests and a GitHub Actions test workflow.

The 1h filter is an explicit hypothesis: EMA20 versus EMA50 on fully closed 1h candles. The runner currently enumerates currently tradeable PF_ USD contracts; this is a survivorship-biased universe and is **not yet** the requested historical trailing-volume-ranked universe. Do not treat its aggregate as a final unbiased multi-symbol result until historical delisted-contract coverage and timestamp-by-timestamp volume ranking are implemented.

The runner accepts one period at a time:
```sh
node research/amd-fvg/run.mjs 60
node research/amd-fvg/run.mjs 90
node research/amd-fvg/run.mjs 180
node research/amd-fvg/run.mjs 365
```
An optional second argument limits the number of symbols for a smoke test. Output is written to `research/amd-fvg/output/` and should not be committed.

The first implementation is a research prototype. It has not yet been run against downloaded Kraken candles in this environment; no performance result is claimed. The test workflow is configured to run on pushes to this research branch.

Engine syntax fix committed. This documentation-only commit triggers a fresh CI smoke run; it does not change the strategy engine or live bot.
