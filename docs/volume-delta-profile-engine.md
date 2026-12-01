# Experimental Volume + Delta Profile Engine

This branch is isolated from the production bot. The engine is a deterministic research module and is not wired into scheduled scans, Telegram delivery, or order execution.

## Strategy contract

- Venue: Kraken Futures.
- Universe: dynamic perpetual contracts ranked by 24-hour quote volume; no fixed symbol list.
- Directions: LONG and SHORT.
- Benchmark variants: VP-only, VP + true trade delta, and VP + delta + absorption.
- The current detector is a research scaffold, not a validated profitable strategy.

## Data model

The profile engine accepts trades as:

`{ timestamp, price, quoteVolume, aggressorSide: "buy" | "sell" }`

`quoteVolume` is quote-currency notional. The engine also accepts `quantity` and calculates `price × quantity` for fixtures or data sources where base quantity is verified. Kraken public execution events provide `usdValue` directly, so the current collector uses that quote notional and avoids guessing contract multipliers.

For true Delta Profile, aggressor side is derived from `Execution.takerOrder.direction` in Kraken's public execution-event schema. Do not infer it from candle direction or assume legacy `history[].side` means aggressor side.

## Profile methodology and controls

- Configurable price bins; volume is quote notional per bin.
- POC is the bin with maximum quote volume.
- Value Area expands from POC toward adjacent bins until the configured share (default 70%) is included.
- Buy aggressor notional is positive delta; sell aggressor notional is negative delta.
- Only closed candles may be evaluated.
- Profile trades must be filtered to timestamps at or before the signal decision time. The current detector still needs a strict decision-time window interface before historical signal results can be trusted.
- Stops, targets, fees, slippage, funding and intrabar fill assumptions are not yet implemented.

## Kraken public adapter

`src/kraken-futures-public-adapter.js` is read-only:

- `GET /tickers`: selects instruments tagged `perpetual`, ranked by `volumeQuote`, excluding suspended and (by default) post-only markets.
- `GET /instruments`: exposes instrument specifications for audit.
- `GET /history`: legacy public fills endpoint; retained for reference only.
- `GET /api/history/v3/market/{tradeable}/executions`: public execution events with maker/taker direction, quote notional and continuation pagination.
- `normalizePublicExecutionEvents()`: uses taker direction as aggressor side and `usdValue` as quote notional.

Official API references:
- [Get tickers](https://docs.kraken.com/api-reference/market-data/get-tickers)
- [Get instruments](https://docs.kraken.com/api-reference/instrument-details/get-instruments)
- [Get trade history](https://docs.kraken.com/api-reference/market-data/get-trade-history)
- [Get public execution events](https://docs.kraken.com/api-reference/market-history/get-public-execution-events)

The legacy `/history` endpoint is limited to the latest 100 trades per response and at most 7 days (or since the latest trading-engine restart). The separate public execution-events endpoint supports `since` / `before` in milliseconds, ascending/descending sort, up to 1,000 events per page, and continuation tokens. Its documentation does not state a retention horizon; availability of a complete 365-day archive must be empirically verified before any 365-day backtest is claimed.

## Persistent raw execution collector

`scripts/collect-kraken-futures-data.mjs` is a Node 22 collector. It is read-only and does not use authentication, KV, Telegram or order endpoints.

One pass (defaults to the last seven days):

```sh
node scripts/collect-kraken-futures-data.mjs --once --limit 25
```

Request an earlier initial range if Kraken has it available:

```sh
node scripts/collect-kraken-futures-data.mjs --once --limit 25 --since 2025-11-30T00:00:00Z
```

Collect one explicitly named Kraken perpetual even when it is outside the current top-volume universe:

```sh
node scripts/collect-kraken-futures-data.mjs --once --symbols PF_RIVERUSD --since 2025-11-30T00:00:00Z --max-pages-per-symbol 5000
```

Explicit symbols are validated against Kraken's current ticker list and must be active perpetual contracts. This is intended for controlled case studies such as RIVER; it does not replace the dynamic-universe collector.

Continuous collection (15-second polling):

```sh
node scripts/collect-kraken-futures-data.mjs --limit 25 --interval-ms 15000 --request-delay-ms 250 --retries 4 --max-pages-per-symbol 1000 --min-quote-volume 100000
```

Raw executions are appended to `data/order-flow/raw-executions/{symbol}.ndjson`; per-symbol checkpoints and recent execution UIDs are stored under `data/order-flow/checkpoints/`. The collector uses a one-second overlap, recent-UID deduplication, bounded retries for rate-limit/transient network failures, and a configurable delay between public API requests. It persists Kraken continuation tokens and resumes paginated backfills across cycles instead of discarding progress when the per-cycle page cap is reached. It must run on a persistent host; GitHub Actions is used for tests, not as an always-on collector. Review API retention, missing pages and data gaps before admitting any period into a backtest.



## Isolated Cloudflare scheduled collector

A separate Cloudflare Worker implementation is provided for persistent collection; it is not the production signal bot:

- Worker entrypoint: `src/order-flow-collector-worker.js`
- Dedicated config: `wrangler.order-flow.toml`
- D1 binding: `ORDERFLOW_DB` → dedicated database `kraken-orderflow-research`
- Durable Object: `CollectorState` for per-symbol pagination checkpoints, a run lease, and recent-UID deduplication
- Schedule: every 5 minutes; each run refreshes the dynamic top-25 perpetual universe and requests one execution page per symbol
- Normalized executions are stored in the dedicated D1 database; checkpoint advances only after database writes succeed
- The collector has no Kraken credentials, Telegram integration, KV dependency, order endpoint, or trading capability
- The D1 database is separate from `crypto-pump-hunter-db`; no production database or Worker is modified

R2 activation is blocked by Cloudflare's account-level requirement to enable it through the Dashboard, so this isolated collector uses D1 instead. D1 capacity and write limits must be monitored; if the dataset approaches practical database limits, activate R2 and migrate raw event storage before expanding collection. Do not deploy the root `wrangler.toml`; it describes the existing bot.

The scheduled collector is a capture-forward/backfill attempt, not proof that Kraken retains a full year of executions. Verify the oldest retrievable timestamp for representative contracts, track gaps, and report actual coverage per symbol before running any requested historical window. Cloudflare D1, Worker, and Durable Object usage may incur charges; review current account pricing before sustained collection.

Worker tests: `node --check src/order-flow-collector-worker.js` and `node --test scripts/order-flow-collector-worker.test.mjs`.

## Offline replay / backtest runner

After enough raw executions have been collected, run:

```sh
node scripts/backtest-volume-delta-profile.mjs --days 60,90,180,365 --interval-minutes 60 --profile-hours 24 --rr 1.5 --fee-bps 0 --slippage-bps 0
```

It replays each eligible symbol for `vp_only`, `vp_delta`, and `vp_delta_absorption`, reports LONG and SHORT separately, and writes `reports/order-flow-backtest.json`. Entries use the next candle open; the stop uses the signal invalidation reference; target defaults to 1.5R; if TP and SL are both touched inside one candle, stop is assumed first. Fees and slippage are configurable in basis points. These are explicit provisional assumptions, not calibrated exchange fills.

A requested window is replayed only when observed timestamp coverage reaches the 98% start-boundary tolerance. The runner now includes the profile lookback as warm-up data but scores trades only inside the requested window. Large NDJSON inputs are streamed from disk and duplicate adjacent execution UIDs are collapsed. This duration check is not a full event-gap audit. The report marks insufficient windows rather than inventing performance. No backtest result exists until the collector has supplied enough historical executions.
\n## RIVER case-study workflow

`.github/workflows/river-orderflow-backtest.yml` collects `PF_RIVERUSD` from 2025-11-30 onward and runs a 60-day 15-minute replay plus 60/90/180/365-day hourly replays, with explicit fee and slippage assumptions. The workflow is read-only and isolated to this research branch. It does not assume that a 365-day history is available: the resulting report must show sufficient observed coverage before a window is accepted.

The historical universe has a separate limitation: Kraken's current ticker ranking cannot reconstruct which contracts were top-volume or even listed at every past date. A backtest over currently retrievable symbols must be labelled as a current-contract cohort, not a fully survivorship-bias-free historical universe. Universe snapshots captured prospectively can improve future research but cannot retroactively remove that bias.

## Current validation status

- Unit tests cover profile calculations, taker-side normalization, public-execution pagination response handling, and collector checkpoint/deduplication behavior.
- The repository-wide `npm test` suite currently has unrelated pre-existing integration failures in signal-ledger tests. The isolated order-flow test job is tracked separately.
- No historical backtest has been run. Do not report 60/90/180/365-day performance until a complete, quality-checked dataset and execution model exist.
- No production integration, deployment or live trading is enabled.
