# Trendline Telegram Signal Bot (MVP)

A small, testable signal-only bot for Binance USD-M USDT perpetuals. It does **not** place orders.

## Rules (v1)
- 15-minute candles; only fully closed candles are evaluated.
- Swing pivots use 2 candles on the left and 2 on the right. A pivot is unavailable until its two right-side candles have closed.
- LONG: the latest two confirmed swing highs form a descending resistance line; a candle closes at least 0.2% above it, after the previous candle was not above the buffered line.
- SHORT: the latest two confirmed swing lows form an ascending support line; a candle closes at least 0.2% below it, after the previous candle was not below the buffered line.
- Stop: latest confirmed opposite pivot. Signals with stop distance >= 8% are discarded.
- Target: 2R.
- Duplicate signal prevention: SQLite key (symbol, side, candle close time).
- Telegram messages are informational; no exchange orders are submitted.

## Run
Python 3.10+; no third-party packages required.

```bash
export TELEGRAM_BOT_TOKEN="123456:..."
export TELEGRAM_CHAT_ID="@your_channel_or_chat_id"
python trendline_bot.py
```

For a one-off scan:
```bash
python trendline_bot.py --once
```

For a quick single-symbol historical test (Binance currently limits each request to 1500 candles):
```bash
python trendline_bot.py --backtest BTCUSDT --days 14 --output btc_15m.csv
```

The backtest checks subsequent candles until TP/SL or the end of downloaded history. If both TP and SL fall inside the same candle, it conservatively counts SL first. Fees are illustrative 0.04% per side and returns are unlevered. This is a smoke-test backtester, not yet a portfolio-wide walk-forward test.

## Telegram setup
1. Create a bot with Telegram's BotFather and copy its token.
2. Add the bot to your private channel/group; for a channel, grant permission to post messages.
3. Set TELEGRAM_CHAT_ID to the channel @username or numeric chat ID.
4. Keep the token private. Do not commit it to GitHub.

## Limitations
- Trendline selection is intentionally mechanical and simple; it does not claim to reproduce any specific trader.
- The latest two qualifying pivots are used; no trendline quality scoring or retest confirmation yet.
- Binance API availability can vary by network/region. The bot runs from your own machine/server.
- Backtest is single-symbol and uses candle OHLC, so intrabar order is unknown; SL-first is the conservative assumption.
- No funding, slippage, liquidation, leverage, position sizing, or partial exits are modelled.


## Automated checks
The GitHub Actions workflow compiles the bot and runs the unit tests on changes to this directory.
