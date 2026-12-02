#!/usr/bin/env python3
"""Download Kraken Futures perpetual candles for the current top-volume universe."""
import argparse
import time
from pathlib import Path
import requests
import pandas as pd

BASE = "https://futures.kraken.com"
TICKERS = BASE + "/derivatives/api/v3/tickers"
CHARTS = BASE + "/api/charts/v1/trade"

def get_json(url, params=None):
    response = requests.get(url, params=params, timeout=30, headers={"Accept":"application/json"})
    response.raise_for_status()
    payload = response.json()
    if payload.get("result") == "error":
        raise RuntimeError(f"Kraken API error: {payload}")
    return payload

def select_universe(top_n):
    payload = get_json(TICKERS)
    rows = payload.get("tickers", [])
    perps = [x for x in rows
             if str(x.get("tag","")).lower() == "perpetual"
             and str(x.get("symbol","")).upper().startswith("PF_")
             and not x.get("suspended", False)
             and x.get("volumeQuote") is not None]
    perps.sort(key=lambda x: float(x.get("volumeQuote",0) or 0), reverse=True)
    btc = next((x for x in perps if x["symbol"].upper() == "PF_XBTUSD"), None)
    selected = [x for x in perps if x["symbol"].upper() != "PF_XBTUSD"][:top_n]
    if btc is None:
        raise RuntimeError("PF_XBTUSD perpetual ticker not found")
    return [btc] + selected

def fetch_candles(symbol, resolution, start, end):
    # Kraken chart endpoint supports from/to in Unix seconds; keep chunks below 5,000 bars.
    step = 900 if resolution == "15m" else 3600
    chunk_seconds = step * 1500
    rows = []
    cursor = start
    while cursor < end:
        chunk_end = min(end, cursor + chunk_seconds)
        url = f"{CHARTS}/{symbol}/{resolution}"
        payload = get_json(url, {"from":cursor, "to":chunk_end})
        candles = payload.get("candles", [])
        for c in candles:
            ms = c.get("time")
            if ms is None:
                continue
            rows.append({
                "timestamp": pd.to_datetime(int(ms), unit="ms", utc=True),
                "open": float(c["open"]), "high": float(c["high"]),
                "low": float(c["low"]), "close": float(c["close"]),
                "volume": float(c.get("volume", 0) or 0)
            })
        if chunk_end <= cursor:
            break
        cursor = chunk_end + step
        time.sleep(0.25)
    if not rows:
        return pd.DataFrame(columns=["timestamp","open","high","low","close","volume"])
    return pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=20, help="number of non-BTC perpetuals by current 24h quote volume")
    ap.add_argument("--days", type=int, default=60)
    ap.add_argument("--out", default="data")
    args = ap.parse_args()
    out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
    end = int(time.time())
    start = end - args.days*86400
    universe = select_universe(args.top)
    (out/"universe_current.json").write_text(pd.Series([
        {"symbol":x["symbol"],"pair":x.get("pair"),"volumeQuote24h":x.get("volumeQuote")}
        for x in universe
    ]).to_json(orient="values", indent=2))
    print("Selected by current 24h quote volume:", ", ".join(x["symbol"] for x in universe))
    for item in universe:
        symbol = item["symbol"].upper()
        file_symbol = "BTC" if symbol == "PF_XBTUSD" else symbol
        for resolution in ("15m","1h"):
            df = fetch_candles(symbol,resolution,start,end)
            path = out/f"{file_symbol}_{resolution}.csv"
            df.to_csv(path,index=False)
            print(f"{symbol} {resolution}: {len(df)} candles -> {path}")
            time.sleep(0.35)
    print("\nWARNING: Universe selection uses today's 24h quote volume. Historical tests on this set have survivorship/universe-selection bias.")

if __name__ == "__main__":
    main()
