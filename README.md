# Crypto Pump Hunter

Telegram bot running on Cloudflare Workers. The active signal architecture contains exactly two independent engines:

1. **Price Action** — issues LONG and SHORT signals for LBank linear USDT perpetual contracts.
2. **Gold HTF Point-1** — issues SHORT-only signals for XAUTUSDT.

Both engines use LBank market data only. Kraken and OKX are not configured as fallback providers. The bot is analytical only and does not submit, modify, or cancel exchange orders.

## Price Action scan

- Discovers the current LBank linear USDT perpetual universe and ranks contracts by 24-hour turnover.
- Considers the 30 highest-turnover contracts for the current Price Action rotation.
- The Worker runs on a five-minute cron. Price Action processes 10 contracts per invocation in three deterministic rotating batches, covering all 30 candidates once every 15 minutes.
- Each selected contract is analyzed using closed 15m, 1h and 4h Mark Price candles.
- Each engine has its own Durable Object scan lock. A failure in one engine is isolated from the other through independent error handling.
- Signal publication is deduplicated through the shared signal-delivery coordinator.

## Gold engine

- The Gold HTF Point-1 strategy remains SHORT-only.
- Gold strategy conditions, entry/stop/target calculations and timeframe selection are maintained in `src/gold-engine.js`.
- Gold scans use LBank XAUTUSDT market data and run independently of Price Action.

## Runtime

- Cloudflare Worker name: `cryptopumphunter`.
- Scheduled trigger: every five minutes.
- Telegram webhook route: `/telegram`.
- The Worker accepts `BOT_TOKEN` or `TELEGRAM_BOT_TOKEN`, `OWNER_ID` or `OWNER_TELEGRAM_ID`, and `WEBHOOK_SECRET` or `TELEGRAM_WEBHOOK_SECRET` as configured secrets.
- Membership features use the configured `APP_KV` binding; scan coordination uses the `SIGNAL_DELIVERY` Durable Object binding.

## Validation

Run all unit and regression tests:

```sh
npm test
```

Build the Worker without deploying:

```sh
npx wrangler deploy --dry-run
```
