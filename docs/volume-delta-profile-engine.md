# Experimental Volume + Delta Profile Engine

This branch is isolated from the production bot. The engine is a pure, deterministic calculation module and is not wired into scheduled scans, Telegram delivery, or order execution.

## Strategy contract

- Venue target: Kraken Futures.
- Universe: dynamic eligible perpetual contracts ranked by recent quote volume; no hard-coded symbol list.
- Directions: LONG and SHORT.
- Profile variants to benchmark: VP-only, VP + true trade delta, and VP + delta + absorption.
- The current module implements the initial profile calculations and a small set of closed-candle candidate patterns. It is a research scaffold, not a validated profitable strategy.

## Data requirements

The exchange adapter must normalize each trade to:

`{ timestamp, price, quantity, aggressorSide: "buy" | "sell" }`

`quantity` must be base-asset quantity, not raw contract count. If the venue reports contracts, the adapter must apply the contract multiplier. Delta is signed quote notional (price × base quantity). Never silently infer true aggressor side from candle direction. If true side is unavailable historically, build a separate estimated-delta dataset and label its results as estimated.

## Profile methodology

- Price bins use configurable `binSize`.
- Volume is quote notional per bin.
- POC is the bin with maximum quote volume.
- Value Area expands from POC toward the larger adjacent bin until the configured share (default 70%) is included.
- Buy delta is positive aggressor quote notional; sell delta is negative aggressor quote notional.

## Safety and anti-lookahead rules

- Only closed candles may be evaluated.
- A profile window may contain only trades timestamped at or before the signal decision time.
- No production signal route is modified by this branch.
- No live orders are placed.
- Stops/targets and backtest execution assumptions must be separately specified and include fees, slippage, funding, and intrabar ambiguity.


## Kraken Futures public adapter

`src/kraken-futures-public-adapter.js` provides read-only access to the public v3 REST API:

- `GET /tickers`: dynamically ranks instruments tagged `perpetual` by `volumeQuote`, excluding suspended markets and (by default) post-only markets.
- `GET /instruments`: exposes the raw instrument metadata for a later contract-specification audit.
- `GET /history?symbol=...`: retrieves public trade fills and passes through Kraken's `lastTime` cursor.
- `normalizeFills(..., { baseQuantityMultiplier })`: converts fill size to base quantity only when a verified multiplier is explicitly supplied. It does not guess contract multipliers and ignores non-`fill` event types.

Example:

```js
import { KrakenFuturesPublicAdapter } from "../src/kraken-futures-public-adapter.js";

const kraken = new KrakenFuturesPublicAdapter();
const universe = await kraken.getDynamicPerpetualUniverse({ limit: 30, minQuoteVolume: 100000 });
const rawFills = await kraken.getTradeHistory({ symbol: universe[0].symbol });
```

**Historical-data limitation:** Kraken's documented public Futures trade-history endpoint returns at most 100 records per response and covers no more than the previous 7 days (or since the most recent trading-engine restart, whichever is sooner). It is not a source for a complete 60/90/180/365-day tick backtest. A separate licensed/archived data source or continuous collection must be established before those backtests can be run. Do not silently extrapolate or label partial history as a full-period test.

The adapter is deliberately dependency-injected (`fetchImpl`) so it can be tested with deterministic fixtures. The reported `size` must not be assumed to equal base-asset quantity: validate the instrument's contract specification and supply the correct multiplier for each contract before using normalized fills in delta calculations.


## Continuous raw-fill collector

`scripts/collect-kraken-futures-data.mjs` is a Node 22, read-only collector. Run once:

```sh
node scripts/collect-kraken-futures-data.mjs --once --limit 25
```

Run continuously (15-second polling by default):

```sh
node scripts/collect-kraken-futures-data.mjs --limit 25 --interval-ms 15000 --min-quote-volume 100000
```

It writes newline-delimited raw fills under `data/order-flow/raw-fills/`, universe snapshots, and per-symbol trade-ID checkpoints. It pages backward to the last checkpoint where possible and reports unbridged checkpoints as gaps. It stores raw contract size and never invents a base-asset multiplier. The collector must run continuously on a persistent host; GitHub Actions is not a suitable always-on data store/collector. Review reported gaps before admitting a symbol/window into any backtest.

The initial bootstrap only retrieves the endpoint's currently available recent history. It cannot reconstruct months of missing tick data. A full-period price-level Volume Profile backtest requires a complete tick archive from a licensed/independent vendor or a previously running collector. Kraken's public history endpoint is explicitly limited to the latest 100 trades before `lastTime`, within at most the prior 7 days or since the latest trading-engine restart. See the official [Get trade history API documentation](https://docs.kraken.com/api/docs/futures-api/trading/get-history).


## Verified Kraken aggressor-side source

For Delta Profile, do not interpret the legacy `history[].side` field as proven aggressor direction: Kraken's public schema lists the field but does not define it as maker or taker side. The collector now uses the public Market History **Get public execution events** endpoint instead. Each execution includes `makerOrder.direction` and `takerOrder.direction`; the taker direction is the aggressor-side input. It also uses the event's `usdValue` as quote notional, so it does not invent a base-asset contract multiplier.

The public execution endpoint supports `since` / `before` timestamps in milliseconds, ascending or descending order, a page size up to 1,000, and a continuation token. The endpoint documentation does not state a retention horizon; availability of a complete 365-day archive must be verified empirically before claiming that period is backtestable. The separate legacy `/history` endpoint is explicitly limited to the latest 100 trades and up to 7 days (or since the latest trading-engine restart).

Collector bootstrap defaults to the previous 7 days; use `--since 2025-11-30T00:00:00Z` to request an earlier start if Kraken has that history available. All raw events remain read-only and are stored locally as NDJSON.
\n## Next integration steps

1. Verify Kraken Futures public trade feed fields and contract multipliers.
2. Build a dynamic universe selector from eligible perpetuals ranked by rolling quote volume.
3. Collect and persist raw trade data with timestamps and source metadata.
4. Add replay/backtest harness for 60/90/180/365-day windows.
5. Compare VP-only, VP+Delta, and VP+Delta+Absorption on identical symbols and execution assumptions.
6. Add unit, integration, and data-quality tests before considering any production integration.
