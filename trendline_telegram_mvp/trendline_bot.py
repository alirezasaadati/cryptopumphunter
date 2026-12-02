#!/usr/bin/env python3
"""Simple, closed-candle trendline breakout scanner for Binance USD-M Futures.

No order placement. Signals are sent to Telegram only when credentials are configured.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sqlite3
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

BASE = "https://fapi.binance.com"
INTERVAL = "15m"
KLINE_LIMIT = 240
PIVOT_LEFT = 2
PIVOT_RIGHT = 2
BREAK_BUFFER = 0.002  # 0.2%
REWARD_RISK = 2.0
FEE_PER_SIDE = 0.0004  # illustrative 0.04%; backtest only
DB_PATH = os.getenv("SIGNAL_DB", "signals.sqlite3")


@dataclass
class Candle:
    open_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_time: int


@dataclass
class Signal:
    symbol: str
    side: str
    candle_time: int
    entry: float
    stop: float
    target: float
    line_value: float
    reason: str


def http_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "trendline-telegram-mvp/1.0"})
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


def get_symbols() -> list[str]:
    info = http_json(BASE + "/fapi/v1/exchangeInfo")
    return [
        s["symbol"] for s in info["symbols"]
        if s.get("status") == "TRADING"
        and s.get("contractType") == "PERPETUAL"
        and s.get("quoteAsset") == "USDT"
    ]


def get_candles(symbol: str, limit: int = KLINE_LIMIT) -> list[Candle]:
    query = urllib.parse.urlencode({"symbol": symbol, "interval": INTERVAL, "limit": limit})
    rows = http_json(BASE + "/fapi/v1/klines?" + query)
    return [Candle(int(r[0]), float(r[1]), float(r[2]), float(r[3]),
                   float(r[4]), float(r[5]), int(r[6])) for r in rows]


def pivot_indices(candles: list[Candle], kind: str, end: int) -> list[int]:
    """Return only pivots whose right-hand confirmation candles have closed by end."""
    out = []
    for i in range(PIVOT_LEFT, end - PIVOT_RIGHT + 1):
        value = candles[i].high if kind == "high" else candles[i].low
        left = candles[i-PIVOT_LEFT:i]
        right = candles[i+1:i+PIVOT_RIGHT+1]
        vals = [c.high if kind == "high" else c.low for c in left + right]
        if kind == "high" and all(value > x for x in vals):
            out.append(i)
        elif kind == "low" and all(value < x for x in vals):
            out.append(i)
    return out


def line_at(i1: int, y1: float, i2: int, y2: float, x: int) -> float:
    return y1 + (y2 - y1) * (x - i1) / (i2 - i1)


def make_signal(candles: list[Candle], symbol: str, end: Optional[int] = None) -> Optional[Signal]:
    """Evaluate the last closed candle using only pivots confirmed by that candle."""
    if end is None:
        end = len(candles) - 1
    if end < 40:
        return None
    c = candles[end]
    highs = pivot_indices(candles, "high", end)
    lows = pivot_indices(candles, "low", end)

    # LONG: resistance line through the latest two confirmed, descending swing highs.
    if len(highs) >= 2:
        a, b = highs[-2], highs[-1]
        if b > a and candles[b].high < candles[a].high:
            line = line_at(a, candles[a].high, b, candles[b].high, end)
            prior_line = line_at(a, candles[a].high, b, candles[b].high, end - 1)
            if c.close > line * (1 + BREAK_BUFFER) and candles[end-1].close <= prior_line * (1 + BREAK_BUFFER):
                stop_candidates = [i for i in lows if i < end]
                if stop_candidates:
                    stop = candles[stop_candidates[-1]].low
                    entry = c.close
                    risk = entry - stop
                    if 0 < risk / entry < 0.08:
                        return Signal(symbol, "LONG", c.close_time, entry, stop,
                                      entry + REWARD_RISK * risk, line,
                                      "15m close above descending trendline")

    # SHORT: support line through the latest two confirmed, ascending swing lows.
    if len(lows) >= 2:
        a, b = lows[-2], lows[-1]
        if b > a and candles[b].low > candles[a].low:
            line = line_at(a, candles[a].low, b, candles[b].low, end)
            prior_line = line_at(a, candles[a].low, b, candles[b].low, end - 1)
            if c.close < line * (1 - BREAK_BUFFER) and candles[end-1].close >= prior_line * (1 - BREAK_BUFFER):
                stop_candidates = [i for i in highs if i < end]
                if stop_candidates:
                    stop = candles[stop_candidates[-1]].high
                    entry = c.close
                    risk = stop - entry
                    if 0 < risk / entry < 0.08:
                        return Signal(symbol, "SHORT", c.close_time, entry, stop,
                                      entry - REWARD_RISK * risk, line,
                                      "15m close below ascending trendline")
    return None


def init_db():
    with sqlite3.connect(DB_PATH) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS sent_signals (
            symbol TEXT NOT NULL, side TEXT NOT NULL, candle_time INTEGER NOT NULL,
            PRIMARY KEY(symbol, side, candle_time))""")


def already_sent(signal: Signal) -> bool:
    with sqlite3.connect(DB_PATH) as db:
        row = db.execute("SELECT 1 FROM sent_signals WHERE symbol=? AND side=? AND candle_time=?",
                         (signal.symbol, signal.side, signal.candle_time)).fetchone()
        return row is not None


def mark_sent(signal: Signal):
    with sqlite3.connect(DB_PATH) as db:
        db.execute("INSERT OR IGNORE INTO sent_signals VALUES (?, ?, ?)",
                   (signal.symbol, signal.side, signal.candle_time))


def send_telegram(text: str):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    chat_id = os.getenv("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        print("Telegram credentials missing; signal printed locally.")
        print(text)
        return
    body = urllib.parse.urlencode({"chat_id": chat_id, "text": text}).encode()
    req = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", data=body)
    with urllib.request.urlopen(req, timeout=20) as response:
        result = json.loads(response.read().decode())
    if not result.get("ok"):
        raise RuntimeError(f"Telegram API error: {result}")


def format_signal(s: Signal) -> str:
    stamp = datetime.fromtimestamp(s.candle_time / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    return (
        f"📈 TRENDLINE {s.side}\n"
        f"Pair: {s.symbol}\nTimeframe: {INTERVAL}\nTime: {stamp}\n"
        f"Entry: {s.entry:.10g}\nStop: {s.stop:.10g}\n"
        f"Target (2R): {s.target:.10g}\n"
        f"Reason: {s.reason}\n"
        "Signal only — no order was placed."
    )


def scan_once(workers: int = 8):
    init_db()
    symbols = get_symbols()
    print(f"Scanning {len(symbols)} USDT perpetual contracts...")
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(get_candles, sym): sym for sym in symbols}
        for fut in as_completed(futures):
            symbol = futures[fut]
            try:
                candles = fut.result()
                # Binance returns the currently-forming candle last; exclude it.
                closed = candles[:-1]
                if not closed:
                    continue
                signal = make_signal(closed, symbol)
                if signal and not already_sent(signal):
                    message = format_signal(signal)
                    send_telegram(message)
                    mark_sent(signal)
                    print(message)
            except Exception as exc:
                print(f"{symbol}: {type(exc).__name__}: {exc}")


def backtest(symbol: str, days: int, output: str):
    """Simple historical test. Same signal rules; conservative SL-first on same candle."""
    limit = min(1500, max(100, days * 96 + 60))
    candles = get_candles(symbol, limit=limit)
    rows = []
    for i in range(40, len(candles) - 1):
        sig = make_signal(candles, symbol, i)
        if not sig:
            continue
        outcome = "OPEN"
        exit_price = None
        exit_time = None
        for future in candles[i+1:]:
            if sig.side == "LONG":
                hit_sl = future.low <= sig.stop
                hit_tp = future.high >= sig.target
            else:
                hit_sl = future.high >= sig.stop
                hit_tp = future.low <= sig.target
            if hit_sl:  # conservative if both barriers occur in one candle
                outcome, exit_price, exit_time = "SL", sig.stop, future.close_time
                break
            if hit_tp:
                outcome, exit_price, exit_time = "TP", sig.target, future.close_time
                break
        gross = 0.0
        if exit_price is not None:
            gross = ((exit_price / sig.entry) - 1) if sig.side == "LONG" else ((sig.entry / exit_price) - 1)
            gross -= 2 * FEE_PER_SIDE
        rows.append({
            "symbol": symbol, "side": sig.side,
            "signal_time_utc": datetime.fromtimestamp(sig.candle_time/1000, tz=timezone.utc).isoformat(),
            "entry": sig.entry, "stop": sig.stop, "target": sig.target,
            "outcome": outcome, "exit_time_ms": exit_time or "",
            "net_return_unlevered_pct": round(gross * 100, 4) if exit_price is not None else "",
        })
    path = Path(output)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]) if rows else [
            "symbol", "side", "signal_time_utc", "entry", "stop", "target",
            "outcome", "exit_time_ms", "net_return_unlevered_pct"])
        writer.writeheader()
        writer.writerows(rows)
    wins = sum(r["outcome"] == "TP" for r in rows)
    losses = sum(r["outcome"] == "SL" for r in rows)
    print(json.dumps({"symbol": symbol, "signals": len(rows), "tp": wins,
                      "sl": losses, "open": len(rows)-wins-losses,
                      "csv": str(path)}, indent=2))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="scan once and exit")
    parser.add_argument("--backtest", metavar="SYMBOL", help="backtest one symbol, e.g. BTCUSDT")
    parser.add_argument("--days", type=int, default=14)
    parser.add_argument("--output", default="backtest_results.csv")
    args = parser.parse_args()
    if args.backtest:
        backtest(args.backtest.upper(), args.days, args.output)
        return
    if args.once:
        scan_once()
        return
    while True:
        now = int(time.time())
        next_slot = ((now // 900) + 1) * 900 + 5
        time.sleep(max(1, next_slot - now))
        try:
            scan_once()
        except Exception as exc:
            print(f"Scan failed: {type(exc).__name__}: {exc}")


if __name__ == "__main__":
    main()
