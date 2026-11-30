#!/usr/bin/env python3
"""BOS + liquidity sweep + supply/demand/FVG retest engine for Kraken PF_XAUUSD."""
import argparse, json, time
from datetime import datetime, timezone
from pathlib import Path
import requests
import numpy as np
import pandas as pd

URL = "https://futures.kraken.com/api/charts/v1/trade/PF_XAUUSD/5m"

def download(days):
    end=int(datetime.now(timezone.utc).timestamp()); start=end-days*86400; rows=[]
    for a in range(start,end,2*86400):
        b=min(a+2*86400,end)
        r=requests.get(URL,params={"from":a,"to":b},timeout=30,headers={"Accept":"application/json"})
        r.raise_for_status(); payload=r.json()
        if "candles" not in payload: raise RuntimeError(f"Unexpected Kraken response: {payload}")
        rows.extend(payload["candles"]); time.sleep(.15)
    if not rows: raise RuntimeError("No PF_XAUUSD candles returned by Kraken Futures.")
    d=pd.DataFrame(rows); d["time"]=pd.to_datetime(pd.to_numeric(d["time"]),unit="ms",utc=True)
    for c in ["open","high","low","close","volume"]: d[c]=pd.to_numeric(d[c],errors="coerce")
    return d.dropna(subset=["time","open","high","low","close"]).drop_duplicates("time").sort_values("time").set_index("time")

def resample(d,rule):
    return d.resample(rule,label="right",closed="left",origin="epoch").agg(
        {"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna(subset=["open","high","low","close"])

def confirmed_pivots(d,left=2,right=2):
    highs=[]; lows=[]; H=d.high.to_numpy(); L=d.low.to_numpy()
    for i in range(left,len(d)-right):
        wh=H[i-left:i+right+1]; wl=L[i-left:i+right+1]
        if H[i]==wh.max() and (wh==H[i]).sum()==1: highs.append((i+right,float(H[i])))
        if L[i]==wl.min() and (wl==L[i]).sum()==1: lows.append((i+right,float(L[i])))
    return highs,lows

def build_setups(m5,rr=2.0,max_stop_pct=1.0):
    m15=resample(m5,"15min"); h1=resample(m5,"1h")
    sh,sl=confirmed_pivots(m15); hh,hl=confirmed_pivots(h1)
    # H1 pivots are contextual only; only pivots confirmed before the M15 event are visible.
    h1_ns=h1.index.asi8; m15_ns=m15.index.asi8
    h1_map=np.searchsorted(h1_ns,m15_ns,side="right")-1
    ph_by_confirm={i:v for i,v in sh}; pl_by_confirm={i:v for i,v in sl}
    hph_by_confirm={i:v for i,v in hh}; hpl_by_confirm={i:v for i,v in hl}
    setups=[]; state=None; last_bos=None
    # Evaluate only fully closed M15 bars; map signal to first M5 bar after close.
    m5_ns=m5.index.asi8
    for i in range(5,len(m15)):
        prev_confirmed_high=[v for ix,v in sh if ix<i]
        prev_confirmed_low=[v for ix,v in sl if ix<i]
        if not prev_confirmed_high or not prev_confirmed_low: continue
        prior_high=prev_confirmed_high[-1]; prior_low=prev_confirmed_low[-1]
        bar=m15.iloc[i]; prev=m15.iloc[i-1]
        # BOS arms a directional reversal setup; subsequent sweep must occur after BOS.
        if bar.close>prior_high and prev.close<=prior_high:
            state={"side":"short","bos_i":i,"bos_level":prior_high}
        elif bar.close<prior_low and prev.close>=prior_low:
            state={"side":"long","bos_i":i,"bos_level":prior_low}
        if not state or i-state["bos_i"]>48: continue
        side=state["side"]
        # Sweep of a distinct, recent liquidity pool, followed by close back inside.
        recent_hi=[v for ix,v in sh if ix<i and i-ix<=32]
        recent_lo=[v for ix,v in sl if ix<i and i-ix<=32]
        if side=="short":
            pools=[v for v in recent_hi if v>state["bos_level"]]
            if not pools: continue
            level=max(pools)
            if not (bar.high>level and bar.close<level): continue
            sweep_extreme=float(bar.high)
            # Bearish displacement and bearish FVG; require FVG to overlap supply candle.
            found=None
            for j in range(i+1,min(i+4,len(m15))):
                x=m15.iloc[j]
                body=abs(x.close-x.open)
                if not (x.close<x.open and body>=0.45*(x.high-x.low)): continue
                if j>=2 and m15.high.iloc[j]<m15.low.iloc[j-2]:
                    f_lo=float(m15.high.iloc[j]); f_hi=float(m15.low.iloc[j-2])
                    for q in range(j-1,max(j-6,0),-1):
                        c=m15.iloc[q]
                        if c.close>c.open:
                            zlo=max(f_lo,float(c.low)); zhi=min(f_hi,float(c.high))
                            if zlo<zhi: found=(j,zlo,zhi); break
                    if found: break
            if not found: continue
            confirm_i,zlo,zhi=found
            # Retest after zone creation; use first later M15 touch.
            for r in range(confirm_i+1,min(confirm_i+25,len(m15))):
                rb=m15.iloc[r]
                if rb.high>=zlo and rb.low<=zhi and rb.close<zhi:
                    t=m15.index[r]+pd.Timedelta(minutes=15)
                    k=int(np.searchsorted(m5_ns,t.value,side="left"))
                    if k>=len(m5): break
                    entry=float(m5.open.iloc[k]); stop=sweep_extreme
                    risk=stop-entry
                    if risk>0 and risk/entry*100<=max_stop_pct:
                        setups.append(dict(side="short",signal_time=m15.index[r].isoformat(),entry_time=m5.index[k].isoformat(),
                          entry=entry,stop=stop,target=entry-rr*risk,risk_pct=risk/entry*100,
                          bos_time=m15.index[state["bos_i"]].isoformat(),sweep_time=m15.index[i].isoformat(),
                          zone_low=zlo,zone_high=zhi,rr=rr))
                    break
            state=None
        else:
            pools=[v for v in recent_lo if v<state["bos_level"]]
            if not pools: continue
            level=min(pools)
            if not (bar.low<level and bar.close>level): continue
            sweep_extreme=float(bar.low); found=None
            for j in range(i+1,min(i+4,len(m15))):
                x=m15.iloc[j]; body=abs(x.close-x.open)
                if not (x.close>x.open and body>=0.45*(x.high-x.low)): continue
                if j>=2 and m15.low.iloc[j]>m15.high.iloc[j-2]:
                    f_lo=float(m15.high.iloc[j-2]); f_hi=float(m15.low.iloc[j])
                    for q in range(j-1,max(j-6,0),-1):
                        c=m15.iloc[q]
                        if c.close<c.open:
                            zlo=max(f_lo,float(c.low)); zhi=min(f_hi,float(c.high))
                            if zlo<zhi: found=(j,zlo,zhi); break
                    if found: break
            if not found: continue
            confirm_i,zlo,zhi=found
            for r in range(confirm_i+1,min(confirm_i+25,len(m15))):
                rb=m15.iloc[r]
                if rb.high>=zlo and rb.low<=zhi and rb.close>zlo:
                    t=m15.index[r]+pd.Timedelta(minutes=15)
                    k=int(np.searchsorted(m5_ns,t.value,side="left"))
                    if k>=len(m5): break
                    entry=float(m5.open.iloc[k]); stop=sweep_extreme
                    risk=entry-stop
                    if risk>0 and risk/entry*100<=max_stop_pct:
                        setups.append(dict(side="long",signal_time=m15.index[r].isoformat(),entry_time=m5.index[k].isoformat(),
                          entry=entry,stop=stop,target=entry+rr*risk,risk_pct=risk/entry*100,
                          bos_time=m15.index[state["bos_i"]].isoformat(),sweep_time=m15.index[i].isoformat(),
                          zone_low=zlo,zone_high=zhi,rr=rr))
                    break
            state=None
    # Deduplicate any repeated entry timestamps; one signal per bar.
    seen=set(); unique=[]
    for s in setups:
        if s["entry_time"] not in seen: unique.append(s); seen.add(s["entry_time"])
    return unique

def execute(d,setups,fee=.0005,slip=.0002,max_hold=288):
    trades=[]; next_free=0
    for s in setups:
        i=int(d.index.get_indexer([pd.Timestamp(s["entry_time"])])[0])
        if i<0 or i<next_free: continue
        long=s["side"]=="long"; entry=s["entry"]*(1+slip if long else 1-slip)
        stop,target=s["stop"],s["target"]; j=min(i+max_hold,len(d)-1); exitp=None; reason="TIME"
        for q in range(i,j+1):
            hi,lo=float(d.high.iloc[q]),float(d.low.iloc[q])
            if (lo<=stop if long else hi>=stop):
                exitp=stop*(1-slip if long else 1+slip); reason="SL"; j=q; break
            if (hi>=target if long else lo<=target):
                exitp=target*(1-slip if long else 1+slip); reason="TP"; j=q; break
        if exitp is None: exitp=float(d.close.iloc[j])*(1-slip if long else 1+slip)
        gross=(exitp-entry)/entry if long else (entry-exitp)/entry
        net=gross-2*fee
        trades.append({**s,"exit_time":d.index[j].isoformat(),"exit":exitp,"exit_reason":reason,
                       "gross_pct":gross*100,"net_pct":net*100})
        next_free=j+1
    return trades

def summary(ts):
    if not ts: return {"trades":0,"wins":0,"losses":0,"win_rate_pct":0,"net_return_pct":0,"profit_factor":None,"max_drawdown_pct":0}
    r=np.array([t["net_pct"]/100 for t in ts]); eq=np.cumprod(1+r); peak=np.maximum.accumulate(np.r_[1.,eq])[1:]
    w,l=r[r>0],r[r<0]
    return {"trades":len(r),"wins":int((r>0).sum()),"losses":int((r<=0).sum()),
      "win_rate_pct":round(float((r>0).mean()*100),2),"net_return_pct":round(float((eq[-1]-1)*100),3),
      "profit_factor":round(float(w.sum()/abs(l.sum())),3) if len(l) and l.sum()!=0 else None,
      "max_drawdown_pct":round(float((eq/peak-1).min()*100),3)}

def main():
    p=argparse.ArgumentParser(); p.add_argument("--days",type=int,default=60); p.add_argument("--rr",type=float,default=2.0)
    p.add_argument("--max-stop-pct",type=float,default=1.0); p.add_argument("--out",default="reports/xau_bos_sweep_fvg_60d")
    a=p.parse_args(); d=download(a.days); setups=build_setups(d,a.rr,a.max_stop_pct); trades=execute(d,setups)
    report={"strategy":"BOS + Liquidity Grab + Supply/Demand/FVG Retest","symbol":"PF_XAUUSD",
      "source":"Kraken Futures public trade candles","timeframe":"M15 signal, 5m execution; H1 context pivots",
      "days_requested":a.days,"data_start":d.index.min().isoformat(),"data_end":d.index.max().isoformat(),
      "candles":len(d),"missing_5m_intervals":int(max(0,(d.index[-1]-d.index[0]).total_seconds()/300+1-len(d))),
      "assumptions":{"target":f"{a.rr}R","max_stop_distance_pct":a.max_stop_pct,"fee_per_side_pct":.05,
        "slippage_per_side_pct":.02,"same_bar_sl_tp":"SL first","max_holding_bars":288,
        "one_position_at_a_time":True,"entry":"first 5m open after closed M15 retest bar"},
      "overall":summary(trades),"long":summary([t for t in trades if t["side"]=="long"]),
      "short":summary([t for t in trades if t["side"]=="short"]),"setups_detected":len(setups),"trades":trades}
    out=Path(a.out); out.parent.mkdir(parents=True,exist_ok=True)
    out.with_suffix(".json").write_text(json.dumps(report,indent=2))
    pd.DataFrame(trades).to_csv(out.with_suffix(".csv"),index=False)
    print(json.dumps({k:v for k,v in report.items() if k!="trades"},indent=2))
if __name__=="__main__": main()
