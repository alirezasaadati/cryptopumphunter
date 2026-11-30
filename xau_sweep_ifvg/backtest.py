#!/usr/bin/env python3
"""Experimental Kraken Futures PF_XAUUSD sweep -> IFVG -> trendline-break backtest."""
import argparse, json, time
from datetime import datetime, timezone
from pathlib import Path
import requests
import numpy as np
import pandas as pd

URL = "https://futures.kraken.com/api/charts/v1/trade/PF_XAUUSD/5m"

def download(days):
    end = int(datetime.now(timezone.utc).timestamp())
    start = end - days * 86400
    rows = []
    # Two-day chunks keep each public candles request bounded.
    for a in range(start, end, 2 * 86400):
        b = min(a + 2 * 86400, end)
        r = requests.get(URL, params={"from": a, "to": b}, timeout=30,
                         headers={"Accept": "application/json"})
        r.raise_for_status()
        data = r.json()
        if "candles" not in data:
            raise RuntimeError(f"Unexpected Kraken response: {data}")
        rows.extend(data["candles"])
        time.sleep(.15)
    if not rows:
        raise RuntimeError("Kraken returned no PF_XAUUSD 5m candles; verify symbol availability.")
    d = pd.DataFrame(rows)
    d["time"] = pd.to_datetime(pd.to_numeric(d["time"]), unit="ms", utc=True)
    for c in ["open", "high", "low", "close", "volume"]:
        d[c] = pd.to_numeric(d[c], errors="coerce")
    return (d.dropna(subset=["time","open","high","low","close"])
             .drop_duplicates("time").sort_values("time").set_index("time"))

def bars(d, rule):
    return d.resample(rule, label="right", closed="left", origin="epoch").agg(
        {"open":"first","high":"max","low":"min","close":"last","volume":"sum"}
    ).dropna(subset=["open","high","low","close"])

def pivot_points(d, left=2, right=2):
    hi, lo = [], []
    H, L = d.high.to_numpy(), d.low.to_numpy()
    for i in range(left, len(d)-right):
        wH, wL = H[i-left:i+right+1], L[i-left:i+right+1]
        if H[i] == wH.max() and (wH == H[i]).sum() == 1:
            hi.append((i+right, d.index[i], float(H[i])))
        if L[i] == wL.min() and (wL == L[i]).sum() == 1:
            lo.append((i+right, d.index[i], float(L[i])))
    return hi, lo

def make_signals(m5):
    m15, h1 = bars(m5,"15min"), bars(m5,"1h")
    h1h,h1l = pivot_points(h1)
    m15h,m15l = pivot_points(m15)
    m5h,m5l = pivot_points(m5)
    # Three-candle fair-value gaps on M15.
    gaps=[]
    for i in range(2,len(m15)):
        if m15.low.iloc[i] > m15.high.iloc[i-2]:
            gaps.append(("bull",float(m15.high.iloc[i-2]),float(m15.low.iloc[i]),i))
        if m15.high.iloc[i] < m15.low.iloc[i-2]:
            gaps.append(("bear",float(m15.high.iloc[i]),float(m15.low.iloc[i-2]),i))
    mp=np.searchsorted(m15.index.asi8,m5.index.asi8,side="right")-1
    hp=np.searchsorted(h1.index.asi8,m5.index.asi8,side="right")-1
    setups=[]; pending=None; last_m15=-1
    for k,ts in enumerate(m5.index):
        p,h=int(mp[k]),int(hp[k])
        if p<3 or h<3: continue
        # Evaluate liquidity sweep only once per fully closed M15 candle.
        if p != last_m15:
            last_m15=p
            rh=[v for c,t,v in m15h if c<p and p-c<=24]
            rl=[v for c,t,v in m15l if c<p and p-c<=24]
            mh=[v for c,t,v in h1h if c<h and h-c<=48]
            ml=[v for c,t,v in h1l if c<h and h-c<=48]
            b,prev=m15.iloc[p],m15.iloc[p-1]
            direction=extreme=None
            highs=rh+mh; lows=rl+ml
            if highs:
                level=max(highs)
                if b.high>level and b.close<level and prev.close>=level*.995:
                    direction,extreme="short",float(b.high)
            if lows:
                level=min(lows)
                if b.low<level and b.close>level and prev.close<=level*1.005:
                    direction,extreme="long",float(b.low)
            if direction:
                # Require an older opposing FVG to be closed through (IFVG).
                flipped=None
                for side,zlo,zhi,created in reversed(gaps):
                    if created>=p: continue
                    if direction=="long" and side=="bear" and b.close>zhi:
                        flipped=(zlo,zhi); break
                    if direction=="short" and side=="bull" and b.close<zlo:
                        flipped=(zlo,zhi); break
                if flipped:
                    pending={"side":direction,"extreme":extreme,"expires":k+36,
                             "ifvg":flipped,"sweep_time":ts.isoformat()}
        if not pending: continue
        if k>pending["expires"]:
            pending=None; continue
        # Long breaks descending swing-high line; short breaks ascending swing-low line.
        pts=[x for x in (m5h if pending["side"]=="long" else m5l) if x[0]<k]
        if len(pts)<2 or k==0: continue
        (_,t1,v1),(_,t2,v2)=pts[-2:]
        if t2==t1: continue
        slope=(v2-v1)/(t2.value-t1.value)
        line_now=v2+slope*(ts.value-t2.value)
        line_prev=v2+slope*(m5.index[k-1].value-t2.value)
        cur,pr=m5.iloc[k],m5.iloc[k-1]
        crossed=(pr.close<=line_prev and cur.close>line_now) if pending["side"]=="long" else (pr.close>=line_prev and cur.close<line_now)
        if not crossed: continue
        if k+1>=len(m5): pending=None; continue
        entry=float(m5.open.iloc[k+1]); stop=pending["extreme"]
        risk=entry-stop if pending["side"]=="long" else stop-entry
        if risk>0 and risk/entry<=.008:
            target=entry+(2*risk if pending["side"]=="long" else -2*risk)
            setups.append({"side":pending["side"],"signal_time":ts.isoformat(),
                           "entry_time":m5.index[k+1].isoformat(),"entry":entry,
                           "stop":stop,"target":target,"risk_pct":risk/entry*100})
        pending=None
    return setups

def execute(d, setups, fee=.0005, slip=.0002, max_hold=288):
    trades=[]; next_free=0
    for s in setups:
        et=pd.Timestamp(s["entry_time"])
        if et not in d.index: continue
        i=d.index.get_loc(et)
        if i<next_free: continue
        long=s["side"]=="long"
        entry=s["entry"]*(1+slip if long else 1-slip)
        stop,target=s["stop"],s["target"]
        j=min(i+max_hold,len(d)-1); exitp=None; reason="TIME"
        for q in range(i,j+1):
            hi,lo=d.high.iloc[q],d.low.iloc[q]
            # Conservative: stop wins if both levels touched in the same candle.
            if (lo<=stop if long else hi>=stop):
                exitp=stop*(1-slip if long else 1+slip); reason="SL"; j=q; break
            if (hi>=target if long else lo<=target):
                exitp=target*(1-slip if long else 1+slip); reason="TP"; j=q; break
        if exitp is None: exitp=float(d.close.iloc[j])*(1-slip if long else 1+slip)
        gross=(exitp-entry)/entry if long else (entry-exitp)/entry
        net=gross-2*fee
        trades.append({**s,"exit_time":d.index[j].isoformat(),"exit":exitp,
                       "exit_reason":reason,"gross_pct":gross*100,"net_pct":net*100})
        next_free=j+1
    return trades

def summary(ts):
    if not ts:
        return {"trades":0,"wins":0,"losses":0,"win_rate_pct":0,"net_return_pct":0,
                "profit_factor":None,"max_drawdown_pct":0}
    r=np.array([x["net_pct"]/100 for x in ts]); eq=np.cumprod(1+r)
    peak=np.maximum.accumulate(np.r_[1.,eq])[1:]; dd=(eq/peak-1)*100
    w,l=r[r>0],r[r<0]
    return {"trades":len(r),"wins":int((r>0).sum()),"losses":int((r<=0).sum()),
            "win_rate_pct":round(float((r>0).mean()*100),2),
            "net_return_pct":round(float((eq[-1]-1)*100),3),
            "profit_factor":round(float(w.sum()/abs(l.sum())),3) if len(l) and l.sum()!=0 else None,
            "max_drawdown_pct":round(float(dd.min()),3)}

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--days",type=int,default=60)
    ap.add_argument("--out",default="reports/xau_pf_xauusd_60d")
    a=ap.parse_args()
    d=download(a.days); setups=make_signals(d); trades=execute(d,setups)
    report={"symbol":"PF_XAUUSD","source":"Kraken Futures public trade candles",
      "timeframe":"5m; H1/M15 derived only from closed 5m bars","days_requested":a.days,
      "data_start":d.index.min().isoformat(),"data_end":d.index.max().isoformat(),
      "candles":len(d),"assumptions":{"target":"2R","max_stop_distance_pct":.8,
      "fee_per_side_pct":.05,"slippage_per_side_pct":.02,"same_bar_sl_tp":"SL first",
      "max_holding_bars":288,"one_position_at_a_time":True},
      "overall":summary(trades),"long":summary([t for t in trades if t["side"]=="long"]),
      "short":summary([t for t in trades if t["side"]=="short"]),"trades":trades}
    out=Path(a.out); out.parent.mkdir(parents=True,exist_ok=True)
    out.with_suffix(".json").write_text(json.dumps(report,indent=2))
    pd.DataFrame(trades).to_csv(out.with_suffix(".csv"),index=False)
    print(json.dumps({k:v for k,v in report.items() if k!="trades"},indent=2))

if __name__=="__main__": main()
