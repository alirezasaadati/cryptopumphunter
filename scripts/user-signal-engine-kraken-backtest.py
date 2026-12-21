#!/usr/bin/env python3
"""Faithful Python port of the user's signal_engine.py strategy for Kraken Futures OHLC backtest."""
import json, sys
import numpy as np
import pandas as pd

CFG = {"adx_min":20,"vol_mult":1.0,"atr_buffer":0.3,"min_stop_atr":1.2,"max_stop_atr":3.0,
       "tp1_r":1.5,"tp2_r":3.0,"fee":0.0005,"slippage":0.0002,"max_hold":72}

def ema(s,n): return s.ewm(span=n,adjust=False).mean()
def rma(s,n): return s.ewm(alpha=1/n,adjust=False).mean()

def add_indicators(df):
    d=df.copy()
    d["ema20"]=ema(d.close,20); d["ema50"]=ema(d.close,50)
    delta=d.close.diff(); up=rma(delta.clip(lower=0),14); down=rma(-delta.clip(upper=0),14)
    d["rsi"]=100-100/(1+up/down)
    prev=d.close.shift()
    tr=pd.concat([d.high-d.low,(d.high-prev).abs(),(d.low-prev).abs()],axis=1).max(axis=1)
    d["atr"]=rma(tr,14)
    hi,lo=d.high.diff(),-d.low.diff()
    plus=pd.Series(np.where((hi>lo)&(hi>0),hi,0),index=d.index)
    minus=pd.Series(np.where((lo>hi)&(lo>0),lo,0),index=d.index)
    pdi=100*rma(plus,14)/d.atr; mdi=100*rma(minus,14)/d.atr
    d["adx"]=rma(100*(pdi-mdi).abs()/(pdi+mdi),14)
    d["vol_avg"]=d.volume.rolling(20).mean()
    d["swing_low"]=d.low.rolling(10).min(); d["swing_high"]=d.high.rolling(10).max()
    return d

def prepare(ltf,htf):
    d=add_indicators(ltf); h=htf.copy()
    e50,e200=ema(h.close,50),ema(h.close,200)
    h["trend"]=np.where((h.close>e200)&(e50>e200),1,np.where((h.close<e200)&(e50<e200),-1,0))
    h.loc[h.index<200,"trend"]=0
    h["ts"]=h.ts+pd.Timedelta(hours=3)
    return pd.merge_asof(d.sort_values("ts"),h[["ts","trend"]].sort_values("ts"),on="ts",direction="backward")

def signal_at(d,i):
    if i<50:return None
    c,p=d.iloc[i],d.iloc[i-1]; side=c.trend
    if side not in (1,-1):return None
    if pd.isna(c.adx) or pd.isna(c.vol_avg) or c.adx<CFG["adx_min"] or c.volume<CFG["vol_mult"]*c.vol_avg:return None
    recent=d.iloc[i-3:i+1]
    if side==1:
        pullback=(recent.low<=recent.ema20).any()
        trigger=c.close>c.ema20 and c.close>p.high and 50<c.rsi<70
        raw_stop=c.swing_low-CFG["atr_buffer"]*c.atr
    else:
        pullback=(recent.high>=recent.ema20).any()
        trigger=c.close<c.ema20 and c.close<p.low and 30<c.rsi<50
        raw_stop=c.swing_high+CFG["atr_buffer"]*c.atr
    if not(pullback and trigger):return None
    entry=c.close; dist=(entry-raw_stop)*side
    if dist>CFG["max_stop_atr"]*c.atr:return None
    dist=max(dist,CFG["min_stop_atr"]*c.atr)
    return {"side":int(side),"entry":entry,"stop":entry-side*dist}

def simulate(d,i,sig):
    side,stop=sig["side"],sig["stop"]; entry=d.open.iloc[i+1]; risk=(entry-stop)*side
    if risk<=0:return None
    tp1=entry+side*risk*CFG["tp1_r"]; tp2=entry+side*risk*CFG["tp2_r"]
    cost=2*(CFG["fee"]+CFG["slippage"])*entry/risk
    banked,size=0.,1.; last=min(i+CFG["max_hold"],len(d)-1)
    for j in range(i+1,last+1):
        high,low,op=d.high.iloc[j],d.low.iloc[j],d.open.iloc[j]
        worst,best=(low,high) if side==1 else (high,low)
        if (worst-stop)*side<=0:
            fill=op if (op-stop)*side<0 else stop
            return banked+size*(fill-entry)*side/risk-cost,j,"SL"
        if size==1. and (best-tp1)*side>=0:
            banked,size,stop=.5*CFG["tp1_r"],.5,entry
        if size<1. and (best-tp2)*side>=0:
            return banked+size*CFG["tp2_r"]-cost,j,"TP2"
    if last<i+CFG["max_hold"]:return None
    return banked+size*(d.close.iloc[last]-entry)*side/risk-cost,last,"TIME"

def run(ds):
    trades=[]
    for dataset in ds:
        raw=pd.DataFrame(dataset["bars5m"])
        raw["ts"]=pd.to_datetime(raw.time,unit="ms",utc=True)
        raw=raw.drop(columns=["time"]).drop_duplicates("ts").sort_values("ts").set_index("ts")
        ltf=raw.resample("1h",label="left",closed="left").agg({"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna().reset_index()
        htf=raw.resample("4h",label="left",closed="left").agg({"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna().reset_index()
        # Only complete 1h/4h bars from source history are included.
        ltf=ltf[ltf.ts+pd.Timedelta(hours=1)<=raw.index.max()+pd.Timedelta(minutes=5)]
        htf=htf[htf.ts+pd.Timedelta(hours=4)<=raw.index.max()+pd.Timedelta(minutes=5)]
        d=prepare(ltf,htf); i=0
        while i<len(d)-1:
            sig=signal_at(d,i); out=simulate(d,i,sig) if sig else None
            if out:
                trades.append({"symbol":dataset["symbol"],"side":"LONG" if sig["side"]==1 else "SHORT","r":float(out[0]),"exit":out[2],"signal_time":str(d.ts.iloc[i]),"entry":float(d.open.iloc[i+1]),"stop":float(sig["stop"])})
                i=out[1]
            else:i+=1
    def stats(rows):
        if not rows:return {"trades":0,"wins":0,"losses":0,"winRatePct":0,"avgR":0,"totalR":0,"profitFactor":0,"maxDrawdownR":0}
        r=np.array([x["r"] for x in rows]); eq=np.r_[0,r.cumsum()]; dd=(np.maximum.accumulate(eq)-eq).max(); loss=-r[r<0].sum()
        return {"trades":len(r),"wins":int((r>0).sum()),"losses":int((r<=0).sum()),"winRatePct":round(float((r>0).mean()*100),2),"avgR":round(float(r.mean()),3),"totalR":round(float(r.sum()),3),"profitFactor":round(float(r[r>0].sum()/loss),3) if loss else "Infinity","maxDrawdownR":round(float(dd),3)}
    groups={}
    for side in ["LONG","SHORT"]:
        groups[side]=stats([t for t in trades if t["side"]==side])
    groups["ALL"]=stats(trades)
    by_symbol={s: {side:stats([t for t in trades if t["symbol"]==s and t["side"]==side]) for side in ["LONG","SHORT"]} for s in sorted(set(t["symbol"] for t in trades))}
    print(json.dumps({"source":"Kraken Futures historical 5m OHLC aggregated to 1h/4h","historyDays":90,"strategy":"user supplied signal logic, next-hour open entries, partial TP1 50%, BE stop, TP2 3R, max 72h; fees/slippage included","summary":groups,"bySymbol":by_symbol,"trades":trades},indent=2))
if __name__=="__main__":
    data=json.load(open(sys.argv[1])); run(data.get("datasets",data))
