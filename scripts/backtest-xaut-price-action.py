#!/usr/bin/env python3
"""Faithful, isolated port of the supplied Pine v5 XAUUSD Price Action Long Engine.
Downloads Kraken XAUT/USD OHLCVT archives; falls back to Kraken's public OHLC API
(720-candle limit) and marks that run as LIMITED. No bot code is imported or changed.
"""
from __future__ import annotations
import csv, io, json, os, re, sys, time, zipfile
from datetime import datetime, timezone
from pathlib import Path
import requests
import pandas as pd
import numpy as np

PAIR = "XAUTUSD"
BASE = Path("artifacts")
BASE.mkdir(exist_ok=True)
ARCHIVE_BASE = "https://assets.kraken.com/marketing/institutions"
INTERVALS = [1, 5, 15, 60, 240, 720, 1440]
HEADERS = ["time", "open", "high", "low", "close", "vwap", "volume", "count"]

def quarter_tags():
    # XAUT was listed during 2025; collect from Q3 2025 through current UTC quarter.
    now = datetime.now(timezone.utc)
    y, q = 2025, 3
    out = []
    while (y, q) <= (now.year, (now.month - 1)//3 + 1):
        out.append(f"{y}Q{q}")
        q += 1
        if q == 5:
            y, q = y + 1, 1
    return out

def read_archive_csv(zf, member):
    raw = zf.read(member)
    # Kraken OHLCVT files are normally headerless comma-separated rows.
    df = pd.read_csv(io.BytesIO(raw), header=None)
    if df.shape[1] < 6:
        return None
    if str(df.iloc[0, 0]).strip().lower() in ("time", "timestamp"):
        df = df.iloc[1:].copy()
    df = df.iloc[:, :8]
    df.columns = HEADERS[:df.shape[1]]
    if not {"time","open","high","low","close"}.issubset(df.columns):
        return None
    for c in ("time","open","high","low","close"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df.dropna(subset=["time","open","high","low","close"])
    df["time"] = pd.to_datetime(df["time"], unit="s", utc=True, errors="coerce")
    return df.dropna(subset=["time"])

def download_archive_history():
    chunks = []
    downloaded = []
    for tag in quarter_tags():
        url = f"{ARCHIVE_BASE}/Kraken_OHLCVT_{tag}.zip"
        try:
            resp = requests.get(url, timeout=90)
            if resp.status_code != 200 or not resp.content.startswith(b"PK"):
                print(f"archive {tag}: HTTP {resp.status_code}, skipped")
                continue
            with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
                matches = [n for n in zf.namelist()
                           if n.lower().endswith((".csv", ".txt"))
                           and PAIR.lower() in n.lower()
                           and re.search(r"[_-]1(?:m)?\.(?:csv|txt)$", n.lower())]
                # Some archive variants put the interval in a parent folder.
                if not matches:
                    matches = [n for n in zf.namelist()
                               if n.lower().endswith(".csv") and PAIR.lower() in n.lower()
                               and ("1" in n.lower().split("/")[-1])]
                for name in matches:
                    part = read_archive_csv(zf, name)
                    if part is not None and len(part):
                        chunks.append(part)
                        downloaded.append({"quarter":tag,"member":name,"rows":len(part)})
            print(f"archive {tag}: downloaded, XAUT 1m files={len(matches)}")
        except Exception as exc:
            print(f"archive {tag}: {type(exc).__name__}: {exc}")
    if chunks:
        df = pd.concat(chunks, ignore_index=True)
        df = df.drop_duplicates("time").sort_values("time").set_index("time")
        return df, {"source":"Kraken downloadable OHLCVT archives","coverage":"archive","archives":downloaded}
    return None, None

def fetch_api_fallback():
    url = "https://api.kraken.com/0/public/OHLC"
    r = requests.get(url, params={"pair":PAIR,"interval":1}, timeout=30)
    r.raise_for_status()
    payload = r.json()
    if payload.get("error"):
        raise RuntimeError(f"Kraken API error: {payload['error']}")
    key = next((k for k in payload["result"] if k != "last"), None)
    if not key:
        raise RuntimeError(f"No OHLC result for {PAIR}: {payload}")
    rows = payload["result"][key]
    df = pd.DataFrame(rows, columns=["time","open","high","low","close","vwap","volume","count"])
    for c in ("time","open","high","low","close"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["time"] = pd.to_datetime(df["time"], unit="s", utc=True)
    df = df.dropna(subset=["time","open","high","low","close"]).set_index("time").sort_index()
    return df, {"source":"Kraken public OHLC API","coverage":"LIMITED: API returns at most 720 recent candles","archives":[]}

def rma(series, length):
    # Wilder RMA seeded with the first length non-NaN observations, as in Pine ta.rma.
    x = series.astype(float).to_numpy()
    out = np.full(len(x), np.nan)
    valid = np.flatnonzero(np.isfinite(x))
    if len(valid) < length: return pd.Series(out, index=series.index)
    seed_idx = valid[length-1]
    out[seed_idx] = float(np.mean(x[valid[:length]]))
    alpha = 1.0 / length
    for i in range(seed_idx + 1, len(x)):
        out[i] = out[i-1] + alpha * (x[i] - out[i-1]) if np.isfinite(x[i]) else out[i-1]
    return pd.Series(out, index=series.index)

def ema(series, length):
    return series.astype(float).ewm(span=length, adjust=False, min_periods=1).mean()

def add_indicators(df):
    d = df.copy()
    prev_close = d.close.shift(1)
    tr = pd.concat([(d.high-d.low).abs(),(d.high-prev_close).abs(),(d.low-prev_close).abs()],axis=1).max(axis=1)
    d["atr"] = rma(tr,14)
    d["ema"] = ema(d.close,50)
    delta = d.close.diff()
    gain = rma(delta.clip(lower=0),14)
    loss = rma((-delta).clip(lower=0),14)
    rs = gain / loss.replace(0,np.nan)
    d["rsi"] = 100 - (100/(1+rs))
    d.loc[(loss==0)&(gain>0),"rsi"] = 100
    d.loc[(loss==0)&(gain==0),"rsi"] = 50
    d["atr_sma20"] = d.atr.rolling(20,min_periods=20).mean()
    return d

def make_htf(df):
    h = df.resample("4h",label="right",closed="right").agg(
        open=("open","first"),high=("high","max"),low=("low","min"),close=("close","last"),volume=("volume","sum") if "volume" in df else ("close","size")
    ).dropna(subset=["close"])
    h["ema"] = ema(h.close,50)
    h["htf_up"] = h.close > h.ema
    # Values are exposed only after the 4h candle closes (no lookahead).
    return h[["close","ema","htf_up"]]

def pivot_levels(d, length=5):
    lows = d.low.to_numpy()
    last_pl = np.full(len(d),np.nan)
    prev_pl = np.full(len(d),np.nan)
    current = previous = np.nan
    n = len(d)
    for i in range(n):
        candidate = i-length
        if candidate >= length:
            window = lows[candidate-length:candidate+length+1]
            # Pine pivotlow: candidate is the lowest point in left/right window.
            if np.isfinite(lows[candidate]) and lows[candidate] == np.nanmin(window):
                previous, current = current, lows[candidate]
        last_pl[i], prev_pl[i] = current, previous
    return pd.Series(last_pl,index=d.index),pd.Series(prev_pl,index=d.index)

def prepare_chart(base, minutes):
    if minutes == 1:
        d = base.copy()
    else:
        rule = f"{minutes}min"
        d = base.resample(rule,label="right",closed="right").agg(
            open=("open","first"),high=("high","max"),low=("low","min"),close=("close","last"),
            volume=("volume","sum") if "volume" in base else ("close","size")
        ).dropna(subset=["open","high","low","close"])
    return d

def run_one(base, minutes):
    d = add_indicators(prepare_chart(base,minutes))
    if len(d) < 100:
        return {"timeframe_min":minutes,"bars":len(d),"status":"insufficient data","trades":[]}
    d["lastPL"],d["prevPL"] = pivot_levels(d,5)
    struct_up = d.lastPL.notna() & d.prevPL.notna() & (d.lastPL > d.prevPL)
    trend_up = (d.close > d.ema) & (struct_up | d.prevPL.isna())
    htf = make_htf(base)
    d = d.join(htf[["htf_up"]].reindex(d.index,method="ffill"))
    htf_up = d.htf_up.fillna(False)
    support = d.lastPL
    near_support = support.notna() & (d.close <= support + d.atr*0.6) & (d.close >= support-d.atr*0.3)
    sweep = support.notna() & (d.low < support) & (d.close > support)
    body = (d.close-d.open).abs()
    lower = np.minimum(d.open,d.close)-d.low
    upper = d.high-np.maximum(d.open,d.close)
    bull_engulf = (d.close>d.open)&(d.close.shift(1)<d.open.shift(1))&(d.close>=d.open.shift(1))&(d.open<=d.close.shift(1))
    bull_pin = (lower>body*2.0)&(d.close>d.open)&(upper<body)
    trigger = bull_engulf | bull_pin
    rsi_ok = d.rsi < 75
    atr_ok = d.atr > d.atr_sma20*0.5
    hours = d.index.hour
    session = ((hours>=8)&(hours<16))|((hours>=13)&(hours<21))
    signal = trend_up & htf_up & (near_support|sweep) & trigger & rsi_ok & atr_ok & session
    signal = signal.fillna(False).to_numpy()
    trades=[]
    highs=d.high.to_numpy(); lows=d.low.to_numpy(); closes=d.close.to_numpy()
    times=d.index
    for i, is_signal in enumerate(signal):
        if not is_signal or i+1>=len(d): continue
        entry=float(closes[i])
        stop=float(min(lows[i],lows[i-1] if i>0 else lows[i])-float(d.atr.iloc[i])*1.2)
        risk=entry-stop
        if not np.isfinite(risk) or risk<=0: continue
        target=entry+risk*2.0
        outcome="OPEN"
        exit_price=float(closes[-1]); exit_time=times[-1]; bars_held=len(d)-1-i
        for j in range(i+1,len(d)):
            hit_sl=lows[j]<=stop
            hit_tp=highs[j]>=target
            if hit_sl and hit_tp:
                outcome="SL (same-bar ambiguity; conservative)"
                exit_price=stop; exit_time=times[j]; bars_held=j-i; break
            if hit_sl:
                outcome="SL"; exit_price=stop; exit_time=times[j]; bars_held=j-i; break
            if hit_tp:
                outcome="TP"; exit_price=target; exit_time=times[j]; bars_held=j-i; break
        pnl_r=(exit_price-entry)/risk
        trades.append({"signal_time":times[i].isoformat(),"entry":entry,"stop":stop,"target":target,
                       "exit_time":exit_time.isoformat(),"exit":exit_price,"result":outcome,
                       "pnl_R":round(pnl_r,6),"bars_held":bars_held})
    closed=[t for t in trades if t["result"]!="OPEN"]
    wins=sum(t["result"]=="TP" for t in closed)
    losses=sum(t["result"].startswith("SL") for t in closed)
    total_r=sum(t["pnl_R"] for t in closed)
    eq=peak=1.0; max_dd=0.0
    for t in sorted(closed,key=lambda x:x["exit_time"]):
        eq*=max(0.000001,1+t["pnl_R"]*0.01) # illustrative 1% risk per trade, compounded
        peak=max(peak,eq); max_dd=max(max_dd,(peak-eq)/peak)
    return {"timeframe_min":minutes,"bars":len(d),"start":times[0].isoformat(),"end":times[-1].isoformat(),
            "signals":len(trades),"closed_trades":len(closed),"open_at_end":len(trades)-len(closed),
            "wins":wins,"losses":losses,"win_rate_pct":round(100*wins/len(closed),2) if closed else None,
            "net_R":round(total_r,4),"avg_R":round(total_r/len(closed),4) if closed else None,
            "profit_factor_R":round(sum(max(0,t["pnl_R"]) for t in closed)/abs(sum(min(0,t["pnl_R"]) for t in closed)),3) if losses else None,
            "max_drawdown_pct_at_1pct_risk":round(max_dd*100,2),"trades":trades}

def main():
    base,meta=download_archive_history()
    if base is None:
        print("No archive candle file found; trying Kraken OHLC API fallback.")
        base,meta=fetch_api_fallback()
    if len(base)==0: raise RuntimeError("No XAUTUSD candles returned.")
    # Kraken archive timestamps are candle-open times; resample using UTC.
    base=base[~base.index.duplicated(keep="last")].sort_index()
    report={"symbol":"XAUT/USD","venue":"Kraken spot","strategy":"User-supplied XAUUSD Price Action Long Engine (Pine v5 port)",
            "settings":{"EMA":50,"HTF":"4h EMA50 enabled","pivot":5,"support_ATR":0.6,"engulfing":True,"pinbar_min_wick_body":2.0,
                        "ATR":14,"SL_ATR":1.2,"RR":2.0,"RSI_max":75,"ATR_filter":"ATR14 > SMA20(ATR14)*0.5",
                        "session_UTC":["08:00-16:00","13:00-21:00"],"risk_model":"1% of equity per trade for illustrative compounding only",
                        "fees":"not specified by source code; excluded","slippage":"not specified by source code; excluded",
                        "overlap":"each signal evaluated independently; overlapping trades allowed",
                        "same_bar_SL_TP":"stop counted first (conservative)"},
            "data":meta,"data_rows":len(base),"data_start":base.index[0].isoformat(),"data_end":base.index[-1].isoformat(),
            "results":[run_one(base,m) for m in INTERVALS]}
    (BASE/"xaut-price-action-report.json").write_text(json.dumps(report,indent=2),encoding="utf-8")
    rows=[]
    for r in report["results"]:
        rows.append({k:v for k,v in r.items() if k!="trades"})
        pd.DataFrame(r.get("trades",[])).to_csv(BASE/f"xaut-price-action-{r['timeframe_min']}m-trades.csv",index=False)
    pd.DataFrame(rows).to_csv(BASE/"xaut-price-action-summary.csv",index=False)
    print(json.dumps({k:v for k,v in report.items() if k!="results"},indent=2))
    print(pd.DataFrame(rows).to_string(index=False))
    if meta["coverage"].startswith("LIMITED"):
        print("WARNING: LIMITED API window only; not a full historical backtest.")
if __name__=="__main__":
    main()
