#!/usr/bin/env python3
"""Download Kraken Futures crypto perpetual candles with explicit OHLC pagination."""
import argparse
import time
from pathlib import Path
import pandas as pd
import requests

BASE = "https://futures.kraken.com"
TICKERS = BASE + "/derivatives/api/v3/tickers"
CHARTS = BASE + "/api/charts/v1/trade"
NON_CRYPTO_BASES = {"XAU", "XAG", "WTI", "BRN", "BRENT", "NG", "OIL", "GAS"}

def get_json(url, params=None):
    response = requests.get(url, params=params, timeout=30, headers={"Accept": "application/json"})
    response.raise_for_status()
    payload = response.json()
    if payload.get("result") == "error":
        raise RuntimeError(f"Kraken API error: {payload}")
    return payload

def is_crypto_perpetual(ticker):
    symbol = str(ticker.get("symbol", "")).upper()
    pair = str(ticker.get("pair", ""))
    base = pair.split(":")[0].strip().upper() if ":" in pair else ""
    return (str(ticker.get("tag", "")).lower() == "perpetual" and symbol.startswith("PF_")
            and not ticker.get("suspended", False) and ticker.get("volumeQuote") is not None
            and bool(base) and base not in NON_CRYPTO_BASES and not base.endswith("X"))

def select_universe(top_n):
    payload = get_json(TICKERS)
    perps = [x for x in payload.get("tickers", []) if is_crypto_perpetual(x)]
    perps.sort(key=lambda x: float(x.get("volumeQuote", 0) or 0), reverse=True)
    btc = next((x for x in perps if x["symbol"].upper() == "PF_XBTUSD"), None)
    if btc is None:
        raise RuntimeError("PF_XBTUSD crypto perpetual ticker not found")
    selected = [x for x in perps if x["symbol"].upper() != "PF_XBTUSD"][:top_n]
    return [btc] + selected

def fetch_candles(symbol, resolution, start, end):
    step = {"5m": 300, "15m": 900, "1h": 3600}[resolution]
    rows, cursor, seen_cursors = [], start, set()
    while cursor < end:
        if cursor in seen_cursors:
            raise RuntimeError(f"Pagination stalled for {symbol} {resolution} at {cursor}")
        seen_cursors.add(cursor)
        payload = get_json(f"{CHARTS}/{symbol}/{resolution}", {"from": cursor, "to": end})
        candles = payload.get("candles", [])
        if not candles:
            break
        page_rows = []
        for candle in candles:
            ms = candle.get("time")
            if ms is None:
                continue
            ts = int(ms) // 1000
            if start <= ts <= end:
                page_rows.append({"timestamp": pd.to_datetime(int(ms), unit="ms", utc=True),
                    "open": float(candle["open"]), "high": float(candle["high"]),
                    "low": float(candle["low"]), "close": float(candle["close"]),
                    "volume": float(candle.get("volume", 0) or 0)})
        rows.extend(page_rows)
        last_ts = max((int(r["timestamp"].timestamp()) for r in page_rows), default=None)
        if last_ts is None or last_ts >= end - step:
            break
        next_cursor = last_ts + step
        if next_cursor <= cursor:
            raise RuntimeError(f"Non-advancing pagination for {symbol} {resolution}")
        cursor = next_cursor
        time.sleep(0.2)
        if len(candles) < 2000 and not payload.get("more_candles", False):
            break
    if not rows:
        return pd.DataFrame(columns=["timestamp", "open", "high", "low", "close", "volume"])
    return pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp").reset_index(drop=True)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--top", type=int, default=20)
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--out", default="data")
    args = parser.parse_args()
    out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
    end = int(time.time()); start = end - args.days * 86400
    universe = select_universe(args.top)
    (out / "universe_current.json").write_text(pd.Series([
        {"symbol": x["symbol"], "pair": x.get("pair"), "volumeQuote24h": x.get("volumeQuote")}
        for x in universe]).to_json(orient="values", indent=2))
    print("Selected crypto perpetuals:", ", ".join(x["symbol"] for x in universe))
    expected = {"5m": args.days * 288, "15m": args.days * 96, "1h": args.days * 24}
    for item in universe:
        symbol = item["symbol"].upper()
        file_symbol = "BTC" if symbol == "PF_XBTUSD" else symbol
        for resolution in ("5m", "15m", "1h"):
            frame = fetch_candles(symbol, resolution, start, end)
            path = out / f"{file_symbol}_{resolution}.csv"
            frame.to_csv(path, index=False)
            coverage = ((frame.timestamp.iloc[-1] - frame.timestamp.iloc[0]).total_seconds()/86400
                        if len(frame) > 1 else 0)
            print(f"{symbol} {resolution}: {len(frame)} candles, {coverage:.2f} days")
            if len(frame) < expected[resolution] * 0.95:
                raise RuntimeError(f"Incomplete {resolution} history for {symbol}: {len(frame)} of about {expected[resolution]}")
            time.sleep(0.15)
    print("WARNING: current 24h-volume universe introduces survivorship/universe-selection bias.")

if __name__ == "__main__":
    main()
