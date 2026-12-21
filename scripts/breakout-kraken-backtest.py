#!/usr/bin/env python3
"""Kraken historical backtest for the user's squeeze-and-breakout overlay."""
import importlib.util, json, sys
import numpy as np
import pandas as pd

spec = importlib.util.spec_from_file_location("user_engine", "scripts/user-signal-engine-kraken-backtest.py")
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)

def prepare(ltf, htf):
    d = base.prepare(ltf, htf)
    width = d["close"].rolling(20).std() / d["close"].rolling(20).mean()
    tight = width <= width.rolling(120).quantile(0.25)
    d["squeeze"] = tight.astype(int).rolling(6).max().shift()
    d["top"] = d["high"].rolling(20).max().shift()
    d["bottom"] = d["low"].rolling(20).min().shift()
    return d

def signal_at(d, i):
    c = d.iloc[i]
    if i < 150 or c["squeeze"] != 1 or c["volume"] < 1.2 * c["vol_avg"]:
        return None
    if c["close"] > c["top"] and c["trend"] >= 0:
        side = 1
    elif c["close"] < c["bottom"] and c["trend"] <= 0:
        side = -1
    else:
        return None
    edge = c["top"] if side == 1 else c["bottom"]
    if (c["close"] - edge) * side > c["atr"]:
        return None
    entry, dist = c["close"], 1.8 * c["atr"]
    return {"side": side, "entry": entry, "stop": entry - side * dist,
            "tp1": entry + side * dist * base.CFG["tp1_r"],
            "tp2": entry + side * dist * base.CFG["tp2_r"]}

def stats(rows):
    if not rows:
        return {"trades":0,"wins":0,"losses":0,"winRatePct":0,"avgR":0,"totalR":0,"profitFactor":0,"maxDrawdownR":0}
    r=np.array([x["r"] for x in rows], dtype=float)
    eq=np.r_[0, r.cumsum()]
    loss=-r[r<0].sum()
    return {"trades":len(r),"wins":int((r>0).sum()),"losses":int((r<=0).sum()),
            "winRatePct":round(float((r>0).mean()*100),2),"avgR":round(float(r.mean()),3),
            "totalR":round(float(r.sum()),3),
            "profitFactor":round(float(r[r>0].sum()/loss),3) if loss else "Infinity",
            "maxDrawdownR":round(float((np.maximum.accumulate(eq)-eq).max()),3)}

def run(payload):
    trades=[]
    for dataset in payload["datasets"]:
        raw=pd.DataFrame(dataset["bars5m"])
        raw["ts"]=pd.to_datetime(raw.time,unit="ms",utc=True)
        raw=raw.drop(columns=["time"]).drop_duplicates("ts").sort_values("ts").set_index("ts")
        agg={"open":"first","high":"max","low":"min","close":"last","volume":"sum"}
        ltf=raw.resample("1h",label="left",closed="left").agg(agg).dropna().reset_index()
        htf=raw.resample("4h",label="left",closed="left").agg(agg).dropna().reset_index()
        ltf=ltf[ltf.ts+pd.Timedelta(hours=1)<=raw.index.max()+pd.Timedelta(minutes=5)]
        htf=htf[htf.ts+pd.Timedelta(hours=4)<=raw.index.max()+pd.Timedelta(minutes=5)]
        d=prepare(ltf,htf)
        i=0
        while i<len(d)-1:
            sig=signal_at(d,i)
            out=base.simulate(d,i,sig) if sig else None
            if out:
                trades.append({"symbol":dataset["symbol"],"side":"LONG" if sig["side"]==1 else "SHORT",
                    "r":float(out[0]),"exit":out[2],"signal_time":str(d.ts.iloc[i]),
                    "entry":float(d.open.iloc[i+1]),"stop":float(sig["stop"])})
                i=out[1]
            else:
                i+=1
    groups={side:stats([t for t in trades if t["side"]==side]) for side in ("LONG","SHORT")}
    groups["ALL"]=stats(trades)
    by_symbol={sym:{side:stats([t for t in trades if t["symbol"]==sym and t["side"]==side])
                    for side in ("LONG","SHORT")} for sym in sorted({t["symbol"] for t in trades})}
    report={"source":"Kraken Futures historical 5m OHLC aggregated to 1h/4h",
        "historyDays":payload.get("metadata",{}).get("daysRequested"),
        "strategy":"Squeeze-and-breakout: 20-bar range, 120-bar 25th percentile volatility squeeze, 6-bar prior squeeze, 1.2x volume, 1.8 ATR stop; base engine execution model with next-hour open, partial TP1/BE/TP2, max hold and fees/slippage",
        "assumptions":["Uses the existing research Python port of signal_engine.py for 4h trend, ATR/volume indicators and trade execution because signal_engine.py itself is not present in this repository branch.",
        "Entry is filled at the next 1h candle open, matching the existing backtest execution convention; the pasted signal's entry field is the signal candle close.",
        "Same-candle stop is checked before targets; partial TP1 then TP2 may occur on the same OHLC bar when both are touched."],
        "summary":groups,"bySymbol":by_symbol,"trades":trades}
    print(json.dumps(report,indent=2,ensure_ascii=False))

if __name__=="__main__":
    payload=json.load(open(sys.argv[1]))
    run(payload)
