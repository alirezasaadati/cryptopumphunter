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

## Next integration steps

1. Verify Kraken Futures public trade feed fields and contract multipliers.
2. Build a dynamic universe selector from eligible perpetuals ranked by rolling quote volume.
3. Collect and persist raw trade data with timestamps and source metadata.
4. Add replay/backtest harness for 60/90/180/365-day windows.
5. Compare VP-only, VP+Delta, and VP+Delta+Absorption on identical symbols and execution assumptions.
6. Add unit, integration, and data-quality tests before considering any production integration.
