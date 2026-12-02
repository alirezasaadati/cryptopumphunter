#!/usr/bin/env python3
"""Download top-volume Kraken crypto perpetuals for Supertrend/HalfTrend tests."""
import argparse, time
from pathlib import Path
import pandas as pd
import requests

BASE = "https://futures.kraken.com"
TICKERS = BASE + "/derivatives/api/v3/tickers"
CHARTS = BASE + "/api/charts/v1/trade"
EXCLUDED = {"XAU","XAG","WTI","BRN","BRENT","NG","OIL","GAS"}

def get_json(url, params=None):
    r = requests.get(url, params=params, timeout=30, headers={"Accept":"application/json"})
    r.raise_for_status()
    obj = r.json()
    if obj.get("result") == "error":
        raise RuntimeError(f"Kraken API error: {obj}")
    return obj

def universe(top):
    tickers = get_json(TICKERS).get("tickers", [])
    valid = []
    for t in tickers:
        sym = str(t.get("symbol","")).upper()
        pair = str(t.get("pair",""))
        base = pair.split(":")[0].strip().upper() if ":" in pair else ""
        if (t.get("tag") == "perpetual" and sym.startswith("PF_") and base
            and base not in EXCLUDED and not base.endswith("X")
            and not t.get("suspended",False) and t.get("volumeQuote") is not None):
            valid.append(t)
    valid.sort(key=lambda x: float(x.get("volumeQuote",0) or 0), reverse=True)
    btc = next((x for x in valid if x["symbol"].upper()=="PF_XBTUSD"), None)
    if btc is None:
        raise RuntimeError("PF_XBTUSD not found in Kraken crypto perpetuals")
    return [btc] + [x for x in valid if x["symbol"].upper()!="PF_XBTUSD"][:top]

def candles(symbol, tf, start, end):
    step = {"5m":300,"15m":900}[tf]
    cursor, seen, rows = start, set(), []
    while cursor < end:
        if cursor in seen: raise RuntimeError(f"Pagination stalled: {symbol} {tf} {cursor}")
        seen.add(cursor)
        obj = get_json(f"{CHARTS}/{symbol}/{tf}", {"from":cursor,"to":end})
        batch = obj.get("candles", [])
        if not batch: break
        page=[]
        for c in batch:
            ms=c.get("time")
            if ms is None: continue
            ts=int(ms)//1000
            if start <= ts <= end:
                page.append({"timestamp":pd.to_datetime(int(ms),unit="ms",utc=True),
                    "open":float(c["open"]),"high":float(c["high"]),
                    "low":float(c["low"]),"close":float(c["close"]),
                    "volume":float(c.get("volume",0) or 0)})
        rows.extend(page)
        last=max((int(x["timestamp"].timestamp()) for x in page),default=None)
        if last is None or last >= end-step: break
        nxt=last+step
        if nxt <= cursor: raise RuntimeError(f"Pagination did not advance: {symbol} {tf}")
        cursor=nxt
        time.sleep(0.12)
        if len(batch)<2000 and not obj.get("more_candles",False): break
    if not rows: return pd.DataFrame(columns=["timestamp","open","high","low","close","volume"])
    return pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp").reset_index(drop=True)

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--top",type=int,default=15)
    p.add_argument("--days",type=int,default=30)
    p.add_argument("--out",default="data")
    a=p.parse_args()
    out=Path(a.out); out.mkdir(parents=True,exist_ok=True)
    end=int(time.time()); start=end-a.days*86400
    selected=universe(a.top)
    symbols=[]
    for t in selected:
        sym=t["symbol"].upper()
        name="BTC" if sym=="PF_XBTUSD" else sym
        symbols.append({"symbol":sym,"file_symbol":name,"pair":t.get("pair"),"volumeQuote24h":t.get("volumeQuote")})
    (out/"universe_current.json").write_text(pd.Series(symbols).to_json(orient="values",indent=2))
    print("Universe:",", ".join(x["symbol"] for x in symbols),flush=True)
    for item in symbols:
        for tf in ("15m","5m"):
            frame=candles(item["symbol"],tf,start,end)
            path=out/f'{item["file_symbol"]}_{tf}.csv'
            frame.to_csv(path,index=False)
            coverage=(frame.timestamp.iloc[-1]-frame.timestamp.iloc[0]).total_seconds()/86400 if len(frame)>1 else 0
            expected=a.days*({"15m":96,"5m":288}[tf])
            print(f'{item["symbol"]} {tf}: {len(frame)}/{expected} candles, {coverage:.1f}d',flush=True)
            if len(frame)<expected*0.90:
                raise RuntimeError(f"Incomplete history {item['symbol']} {tf}: {len(frame)}/{expected}")
            time.sleep(0.1)
    print("NOTE: current-volume universe has survivorship/universe-selection bias.",flush=True)

if __name__=="__main__": main()
