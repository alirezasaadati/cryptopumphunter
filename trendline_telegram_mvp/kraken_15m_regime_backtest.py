#!/usr/bin/env python3
"""Three regime-aware Kraken 15m trendline tests using official quarterly OHLCVT archive."""
import csv, json, os, glob, zipfile, io
from datetime import datetime, timezone
import numpy as np
import pandas as pd
from scipy.signal import find_peaks

LOOKBACK=50
RR=2.0
PAIRS={"BTC":"XBTUSD","ETH":"ETHUSD","SOL":"SOLUSD","XRP":"XRPUSD","ADA":"ADAUSD","DOGE":"XDGUSD","DOT":"DOTUSD","LINK":"LINKUSD","LTC":"LTCUSD"}
START=os.getenv("START_DATE","2026-08-01")
END=os.getenv("END_DATE","2026-09-30")
EVAL_START=os.getenv("EVAL_START",START)

def read_pair(zf,pair):
    candidates=[n for n in zf.namelist() if n.lower().endswith(".csv") and pair.lower() in n.lower() and ("15" in n.lower().split("/")[-1])]
    if not candidates:
        raise FileNotFoundError(f"No 15m CSV for {pair}; sample files: {[n for n in zf.namelist() if n.lower().endswith('.csv')][:15]}")
    name=sorted(candidates,key=len)[0]
    raw=pd.read_csv(io.BytesIO(zf.read(name)),header=None)
    if raw.shape[1] < 7: raise ValueError(f"Unexpected columns in {name}: {raw.shape}")
    raw=raw.iloc[:,:7]; raw.columns=["time","open","high","low","close","volume","trades"]
    raw["time"]=pd.to_numeric(raw["time"],errors="coerce")
    for c in ["open","high","low","close","volume"]: raw[c]=pd.to_numeric(raw[c],errors="coerce")
    raw=raw.dropna(subset=["time","open","high","low","close"]).drop_duplicates("time").sort_values("time")
    raw["time"]=pd.to_datetime(raw["time"],unit="s",utc=True)
    raw=raw.set_index("time")
    raw=raw.loc[(raw.index>=pd.Timestamp(START,tz="UTC")) & (raw.index<pd.Timestamp(END,tz="UTC")+pd.Timedelta(days=1))]
    return raw[["open","high","low","close","volume"]]

def signal_at(df,i,rr=RR,volume_confirm=False):
    recent=df.iloc[i-LOOKBACK+1:i+1]
    highs=recent.high.to_numpy(); lows=recent.low.to_numpy(); closes=recent.close.to_numpy()
    hp,_=find_peaks(highs,distance=5); lp,_=find_peaks(-lows,distance=5)
    last,prev=closes[-1],closes[-2]; idx=len(recent)-1
    if len(hp)>=2:
        a,b=hp[-2],hp[-1]
        if highs[b]<highs[a]:
            slope=(highs[b]-highs[a])/(b-a); line=slope*idx+(highs[a]-slope*a)
            volume_ok = True
            if volume_confirm:
                prior_vol = df.volume.iloc[i-20:i]
                volume_ok = len(prior_vol)==20 and df.volume.iloc[i] > 1.5*prior_vol.mean()
            if prev<=line and last>line and volume_ok:
                sl=min(lows[-3:])*.995
                if sl<last: return ("LONG",last,sl,last+(last-sl)*rr)
    if len(lp)>=2:
        a,b=lp[-2],lp[-1]
        if lows[b]>lows[a]:
            slope=(lows[b]-lows[a])/(b-a); line=slope*idx+(lows[a]-slope*a)
            if prev>=line and last<line:
                sl=max(highs[-3:])*1.005; tp=last-(sl-last)*RR
                if sl>last and tp>0: return ("SHORT",last,sl,tp)
    return None

def btc_regime(btc):
    # Candle index is its opening time; shift to close time before building completed 4h bars.
    s=btc.close.copy(); s.index=s.index+pd.Timedelta(minutes=15)
    h4=s.resample("4h",label="right",closed="right").last().dropna()
    ema=h4.ewm(span=50,adjust=False).mean()
    regime=pd.DataFrame({"bull":(h4>ema)&(ema>ema.shift(1)),"bear":(h4<ema)&(ema<ema.shift(1))})
    return regime

def run_variant(frames,regimes,name,allowed,rr=RR,exclude_symbols=None,volume_confirm=False):
    trades=[]
    exclude_symbols = set(exclude_symbols or [])
    for sym,df in frames.items():
        if sym=="BTC" or sym in exclude_symbols: continue
        closes=df.index+pd.Timedelta(minutes=15)
        last_exit=None
        for i in range(LOOKBACK-1,len(df)-1):
            sig=signal_at(df,i,rr=rr,volume_confirm=volume_confirm)
            if not sig: continue
            side,entry,sl,tp=sig; t=closes[i]
            if t < pd.Timestamp(EVAL_START,tz="UTC"): continue
            if side not in allowed: continue
            if name.startswith("LONG_BULL"):
                if t < regimes.index[0] or not bool(regimes["bull"].asof(t)): continue
            if name=="SHORT_BEAR":
                if t < regimes.index[0] or not bool(regimes["bear"].asof(t)): continue
            if last_exit is not None and t<last_exit: continue
            outcome="OPEN"; exit_time=None; exit_price=None
            for j in range(i+1,len(df)):
                bar=df.iloc[j]
                hit_sl=(bar.low<=sl) if side=="LONG" else (bar.high>=sl)
                hit_tp=(bar.high>=tp) if side=="LONG" else (bar.low<=tp)
                if hit_sl:
                    outcome="SL"; exit_time=closes[j]; exit_price=sl; break
                if hit_tp:
                    outcome="TP"; exit_time=closes[j]; exit_price=tp; break
            net=None
            if exit_price is not None:
                gross=(exit_price/entry-1) if side=="LONG" else (entry/exit_price-1)
                net=(gross-.0008)*100
                last_exit=exit_time
            else:
                last_exit=closes[-1]
            trades.append({"variant":name,"symbol":sym,"side":side,"signal_utc":t.isoformat(),"entry":entry,"sl":sl,"tp":tp,"outcome":outcome,"exit_time_utc":exit_time.isoformat() if exit_time is not None else "","net_return_pct":round(net,5) if net is not None else ""})
    return trades

def main():
    zpath=os.getenv("OHLCVT_ZIP","Kraken_OHLCVT_2026Q3.zip")
    with zipfile.ZipFile(zpath) as zf:
        frames={s:read_pair(zf,p) for s,p in PAIRS.items()}
    btc=frames["BTC"]
    regimes=btc_regime(btc)
    frames={s:d for s,d in frames.items() if s!="BTC"}
    variants=[
        ("LONG_BULL_BASE",{"LONG"},RR,None,False),
        ("LONG_BULL_NO_LINK",{"LONG"},RR,{"LINK"},False),
        ("LONG_BULL_1_5R",{"LONG"},1.5,None,False),
        ("LONG_BULL_VOLUME_1_5X",{"LONG"},RR,None,True),
    ]
    all_trades=[]; summaries=[]
    for name,allowed,rr,excluded,vol_confirm in variants:
        ts=run_variant(frames,regimes,name,allowed,rr=rr,exclude_symbols=excluded,volume_confirm=vol_confirm); all_trades.extend(ts)
        closed=[x for x in ts if x["outcome"] in ("TP","SL")]
        wins=sum(x["outcome"]=="TP" for x in closed)
        summaries.append({"variant":name,"signals":len(ts),"tp":wins,"sl":len(closed)-wins,"open":len(ts)-len(closed),"win_rate_pct":round(wins/len(closed)*100,2) if closed else None,"avg_net_return_pct":round(float(np.mean([x["net_return_pct"] for x in closed])),5) if closed else None,"sum_net_return_pct":round(float(sum(x["net_return_pct"] for x in closed)),5) if closed else None,"profit_factor":round(sum(max(0,float(x["net_return_pct"])) for x in closed)/abs(sum(min(0,float(x["net_return_pct"])) for x in closed)),5) if any(float(x["net_return_pct"])<0 for x in closed) else None})
    pd.DataFrame(all_trades).to_csv("kraken_15m_regime_trades.csv",index=False)
    summary={"exchange":"Kraken Spot","timeframe":"15m","period_start":START,"period_end":END,"evaluation_start":EVAL_START,"symbols":list(frames),"btc_regime":"completed 4h close vs EMA50 with EMA50 slope confirmation","overlap_policy":"one open trade per symbol per variant; later signals skipped until exit","fee_pct_per_side":0.04,"volume_rule":"breakout candle volume > 1.5x mean volume of preceding 20 candles","variants":summaries,"candles_by_symbol":{s:len(d) for s,d in frames.items()},"btc_candles":len(btc)}
    with open("kraken_15m_regime_summary.json","w") as f: json.dump(summary,f,indent=2)
    print("SUMMARY_JSON="+json.dumps(summary),flush=True)

if __name__=="__main__": main()

# Trigger regime backtest after workflow registration.
