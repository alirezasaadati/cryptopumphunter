#!/usr/bin/env python3
"""MTF support/resistance confluence research, using closed-bar pivot confirmation.

The event definitions are a deterministic OHLCV port of the public LuxAlgo
Support and Resistance Signals MTF concepts. It is not TradingView's runtime;
parity must be checked against exported chart signals before production use.
"""
import json
from pathlib import Path
import numpy as np
import pandas as pd
import backtest_four_way as bt

DATA=Path("optimization_data")
OUT=Path("luxalgo_mtf_sr_results")
STOP_ATR=1.5
TARGET_MOVE=0.03
ST_PERIOD=7
ST_MULT=3.0
HT_AMPLITUDE=2
SR_DETECTION_LENGTH=15
SR_MARGIN=2.0
ATR_PERIOD=17
VOL_PERIOD=17
VARIANTS=("TEST","REJECTION","RETEST","TEST_REJECTION")

def st_direction(df):
    a=bt.atr(df,ST_PERIOD)
    hl2=(df.high+df.low)/2
    upper=hl2+ST_MULT*a; lower=hl2-ST_MULT*a
    fu=upper.to_numpy(copy=True); fl=lower.to_numpy(copy=True)
    close=df.close.to_numpy()
    direction=np.ones(len(df),dtype=int)
    for i in range(1,len(df)):
        if not np.isfinite(fu[i-1]) or not np.isfinite(fl[i-1]) or not np.isfinite(a.iloc[i]):
            direction[i]=direction[i-1]; continue
        fu[i]=upper.iloc[i] if upper.iloc[i]<fu[i-1] or close[i-1]>fu[i-1] else fu[i-1]
        fl[i]=lower.iloc[i] if lower.iloc[i]>fl[i-1] or close[i-1]<fl[i-1] else fl[i-1]
        direction[i]=(1 if close[i]>fu[i] else -1) if direction[i-1]==-1 else (-1 if close[i]<fl[i] else 1)
    return pd.Series(direction,index=df.index)

def sr_events(df, chart_minutes, detection_minutes):
    """Causal MTF pivot zones and one-shot interaction events."""
    x=df.reset_index(drop=True)
    n=len(x); length=max(2,int(round(SR_DETECTION_LENGTH*detection_minutes/chart_minutes)))
    hi=x.high.astype(float); lo=x.low.astype(float); op=x.open.astype(float)
    cl=x.close.astype(float); vol=x.volume.astype(float)
    range_hi=hi.rolling(length,min_periods=length).max()
    range_lo=lo.rolling(length,min_periods=length).min()
    # A pivot at t-length is only known after 'length' right-side bars.
    candidate_hi=hi.shift(length)
    candidate_lo=lo.shift(length)
    ph=candidate_hi.eq(hi.rolling(2*length+1,min_periods=2*length+1).max())
    pl=candidate_lo.eq(lo.rolling(2*length+1,min_periods=2*length+1).min())
    atr=bt.atr(x,ATR_PERIOD)
    vavg=vol.rolling(VOL_PERIOD,min_periods=VOL_PERIOD).mean()
    upper_wick=hi-np.maximum(op,cl)
    lower_wick=np.minimum(op,cl)-lo
    high_volume=vol.ge(1.618*vavg)
    long_test=np.zeros(n,bool); short_test=np.zeros(n,bool)
    long_rej=np.zeros(n,bool); short_rej=np.zeros(n,bool)
    long_retest=np.zeros(n,bool); short_retest=np.zeros(n,bool)
    resistance=None; support=None
    resistance_broken=False; support_broken=False
    resistance_tested=False; support_tested=False
    resistance_retested=False; support_retested=False
    # zones: [bottom, top, width_fraction]
    for i in range(n):
        if i < 2*length: continue
        span_hi=range_hi.iloc[i]; span_lo=range_lo.iloc[i]
        if not np.isfinite(span_hi) or span_hi<=0 or not np.isfinite(span_lo): continue
        frac=(span_hi-span_lo)/span_hi
        if bool(ph.iloc[i]):
            p=float(candidate_hi.iloc[i])
            width=p*frac*.17*SR_MARGIN
            resistance=(p-width,p,frac)
            resistance_broken=False; resistance_tested=False; resistance_retested=False
        if bool(pl.iloc[i]):
            p=float(candidate_lo.iloc[i])
            width=p*frac*.17*SR_MARGIN
            support=(p,p+width,frac)
            support_broken=False; support_tested=False; support_retested=False
        # Process confirmed closes, then interaction with the latest active zone.
        if resistance is not None:
            rb,rt,_=resistance
            if cl.iloc[i] > rt*(1+frac*.17) and not resistance_broken:
                resistance_broken=True
                # New support after bullish break.
                support=(rb,rt,frac); support_broken=False; support_tested=False; support_retested=False
            elif resistance_broken and i>0 and op.iloc[i-1]<rt and hi.iloc[i-1]>rb and cl.iloc[i-1]<rb and not resistance_retested:
                short_retest[i]=True; resistance_retested=True
            elif not resistance_broken and not resistance_tested and i>0 and hi.iloc[i-1]>rb and cl.iloc[i-1]<rt and cl.iloc[i]<rt:
                short_test[i]=True; resistance_tested=True
            elif not resistance_broken and i>0 and hi.iloc[i]>rb*(1-frac*.17):
                if np.isfinite(atr.iloc[i-1]) and lower_wick.iloc[i-1]>=1.618*atr.iloc[i-1] and bool(high_volume.iloc[i-1]):
                    long_rej[i]=True
        if support is not None:
            sb,st,_=support
            if cl.iloc[i] < sb*(1-frac*.17) and not support_broken:
                support_broken=True
                resistance=(sb,st,frac); resistance_broken=False; resistance_tested=False; resistance_retested=False
            elif support_broken and i>0 and op.iloc[i-1]>sb and lo.iloc[i-1]<st and cl.iloc[i-1]>st and not support_retested:
                long_retest[i]=True; support_retested=True
            elif not support_broken and not support_tested and i>0 and lo.iloc[i-1]<st and cl.iloc[i-1]>sb and cl.iloc[i]>sb:
                long_test[i]=True; support_tested=True
            elif not support_broken and i>0 and lo.iloc[i]<st*(1+frac*.17):
                if np.isfinite(atr.iloc[i-1]) and upper_wick.iloc[i-1]>=1.618*atr.iloc[i-1] and bool(high_volume.iloc[i-1]):
                    short_rej[i]=True
    return {"TEST_LONG":long_test,"TEST_SHORT":short_test,
            "REJECTION_LONG":long_rej,"REJECTION_SHORT":short_rej,
            "RETEST_LONG":long_retest,"RETEST_SHORT":short_retest}

def build_frame(raw, chart_minutes, detection_minutes):
    x=raw.copy()
    x["timestamp"]=pd.to_datetime(x.timestamp,utc=True)
    x=x.sort_values("timestamp").drop_duplicates("timestamp").reset_index(drop=True)
    x["st"]=st_direction(x)
    x["ht"]=bt.halftrend(x,HT_AMPLITUDE)
    x["atr"]=bt.atr(x,10)  # fixed stop ATR, same as previous benchmark
    x["trend_long"]=(x.st==1)&(x.ht==1)
    x["trend_short"]=(x.st==-1)&(x.ht==-1)
    events=sr_events(x,chart_minutes,detection_minutes)
    for k,v in events.items(): x[k]=v
    x["LONG_TEST"]=x.trend_long & x.TEST_LONG
    x["SHORT_TEST"]=x.trend_short & x.TEST_SHORT
    x["LONG_REJECTION"]=x.trend_long & x.REJECTION_LONG
    x["SHORT_REJECTION"]=x.trend_short & x.REJECTION_SHORT
    x["LONG_RETEST"]=x.trend_long & x.RETEST_LONG
    x["SHORT_RETEST"]=x.trend_short & x.RETEST_SHORT
    x["LONG_TEST_REJECTION"]=x.trend_long & (x.TEST_LONG|x.REJECTION_LONG)
    x["SHORT_TEST_REJECTION"]=x.trend_short & (x.TEST_SHORT|x.REJECTION_SHORT)
    return x

def simulate(df,symbol,side,tf,variant):
    sig_col=f"{side}_{variant}"
    signals=df[sig_col].to_numpy(bool); sign=1 if side=="LONG" else -1
    rows=[]; i=0; n=len(df)
    while i<n-1:
        if not signals[i] or not np.isfinite(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
            i+=1; continue
        entry_i=i+1; entry=float(df.open.iloc[entry_i]); risk=STOP_ATR*float(df.atr.iloc[i])
        if entry<=0 or risk<=0: i+=1; continue
        stop=entry-sign*risk; target=entry*(1+sign*TARGET_MOVE)
        outcome="UNRESOLVED"; exit_i=n-1
        for j in range(entry_i,n):
            h=float(df.high.iloc[j]); l=float(df.low.iloc[j])
            stop_hit=(l<=stop) if sign==1 else (h>=stop)
            target_hit=(h>=target) if sign==1 else (l<=target)
            if stop_hit: outcome="LOSS"; exit_i=j; break
            if target_hit: outcome="WIN"; exit_i=j; break
        rows.append({"symbol":symbol,"side":side,"timeframe":tf,"variant":variant,
          "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[entry_i].isoformat(),
          "resolution_time":df.timestamp.iloc[exit_i].isoformat(),"entry":entry,"stop":stop,
          "target":target,"outcome":outcome,"bars_to_resolution":exit_i-entry_i})
        i=exit_i+1 if outcome!="UNRESOLVED" else n
    return rows

def summarize(rows):
    d=pd.DataFrame(rows)
    if d.empty: return {"signals":0,"wins":0,"losses":0,"unresolved":0,"resolved":0,"win_rate_pct":None}
    wins=int((d.outcome=="WIN").sum()); losses=int((d.outcome=="LOSS").sum())
    unresolved=int((d.outcome=="UNRESOLVED").sum()); resolved=wins+losses
    return {"signals":len(d),"wins":wins,"losses":losses,"unresolved":unresolved,"resolved":resolved,
      "win_rate_pct":round(wins/resolved*100,2) if resolved else None,
      "target_hit_rate_all_signals_pct":round(wins/len(d)*100,2),
      "avg_bars_to_resolution":round(float(d[d.outcome!="UNRESOLVED"].bars_to_resolution.mean()),2) if resolved else None}

def main():
    universe=json.loads((DATA/"universe_current.json").read_text())
    allrows=[]; results={}
    for side,tf,minutes,detect in [("SHORT","15m",15,60),("LONG","45m",45,240)]:
        for variant in VARIANTS:
            subset=[]
            for item in universe:
                path=DATA/f'{item["file_symbol"]}_15m.csv'
                if not path.exists(): continue
                raw=pd.read_csv(path)
                raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
                raw=raw.sort_values("timestamp").reset_index(drop=True)
                if minutes==45: raw=bt.resample_ohlcv(raw,45)
                if len(raw)<max(100,2*int(SR_DETECTION_LENGTH*detect/minutes)+50): continue
                df=build_frame(raw,minutes,detect)
                subset.extend(simulate(df,item["symbol"],side,tf,variant))
            key=f"{side}_{tf}_{variant}"
            results[key]=summarize(subset); allrows.extend(subset)
            print(key,json.dumps(results[key],ensure_ascii=False),flush=True)
    OUT.mkdir(parents=True,exist_ok=True)
    trades=pd.DataFrame(allrows); trades.to_csv(OUT/"luxalgo_mtf_sr_trades.csv",index=False)
    settings={"history_days":180,"universe":"BTC plus dynamic top 15 Kraken crypto perpetuals by current 24h quote volume",
      "timeframes":{"SHORT":"15m chart / 1h detection","LONG":"45m chart / 4h detection"},
      "candles":"standard OHLCV; MTF pivots confirmed only after right-side bars close",
      "supertrend":{"atr_period":ST_PERIOD,"multiplier":ST_MULT},"halftrend_amplitude":HT_AMPLITUDE,
      "sr_detection_length":SR_DETECTION_LENGTH,"sr_margin":SR_MARGIN,
      "signal":"SuperTrend and HalfTrend direction aligned; enter on subsequent MTF S&R event",
      "variants":list(VARIANTS),"stop":"1.5 x ATR(10)","target":"3% favorable underlying price move (30% gross margin return at 10x)",
      "entry":"next chart candle open after confirmed event","same_candle_tie":"stop first",
      "caveats":["This is a deterministic OHLCV research port of the public LuxAlgo indicator concepts, not a TradingView runtime execution; compare exported signal timestamps for parity.",
      "Pivot zones become known only after the right-side pivot window closes; no future data is used at signal time.",
      "Current-volume universe has survivorship/universe-selection bias.",
      "No funding, liquidation, fees, slippage or exchange fill simulation."]}
    (OUT/"luxalgo_mtf_sr_summary.json").write_text(json.dumps({"settings":settings,"results":results},indent=2,ensure_ascii=False))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
