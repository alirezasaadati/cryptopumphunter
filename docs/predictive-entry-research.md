# Predictive Entry Research

This branch is isolated from production. The new engine is not imported by the Worker scan path and cannot publish Telegram signals.

## Research flow

1. Build 1H and 4H candles only from fully closed 5m candles.
2. Derive confirmed 1H structure and the latest confirmed 1H support/resistance.
3. Create a WATCH scenario while price approaches a relevant level.
4. Promote it to a signal only after a fully closed 5m candle touches/reclaims the level and the live quote remains inside the entry-drift limit.
5. Calculate a structural stop and 1.5R / 2.2R / 3R targets.

The first research version is intentionally conservative: 1H must align with the trade and an opposing 4H structure blocks the setup. This is a testable starting hypothesis, not a claim that the model predicts market direction reliably.

## Historical dataset

The replay expects one JSON file shaped like this:

```json
{
  "datasets": [
    {
      "symbol": "BTCUSDT",
      "bars5m": [
        {
          "time": 1760000000000,
          "open": 100,
          "high": 101,
          "low": 99,
          "close": 100.5,
          "volume": 12
        }
      ]
    }
  ]
}
```

`time` is the 5m candle OPEN timestamp in milliseconds. Candles must be sorted ascending, unique, and fully closed. The context builder rejects incomplete 1H/4H buckets rather than manufacturing partial higher-timeframe candles. Supply at least five days of continuous 5m history for the 30-candle 4H warm-up; 30 days is preferable for a meaningful comparison.

## Run

```bash
npm test
node scripts/predictive-entry-backtest.mjs ./path/to/history.json
```

The report includes total, LONG-only and SHORT-only trade counts, win rate, average R, total R, and each trade's exit. If stop and target are both touched in one 5m bar, the replay assumes the stop happened first.

## No-lookahead requirements

- At replay index `i`, the entry engine receives only `bars5m[0..i]`.
- 1H/4H aggregates must have closed by the end timestamp of bar `i`.
- Swing levels use the pivot confirmation rules in the existing Price Action engine.
- Exit evaluation starts at bar `i+1`; future bars are never passed to entry logic.
- A same-bar stop/target collision is resolved against the strategy.

## Not yet production-ready

This branch currently contains the predictive rules and replay harness only. It does not fetch history, modify `src/index.js`, change production signal direction policy, or publish signals. Before comparing it with the current engine, use the same symbols, time window, fees/slippage assumptions, and conservative fill model for both systems.
