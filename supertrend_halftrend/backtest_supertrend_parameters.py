#!/usr/bin/env python3
"""Isolated Supertrend parameter sweep; raw OHLC, strict simultaneous flips."""
import json
from pathlib import Path
import pandas as pd
import numpy as np
import backtest_four_way as bt

DATA=Path("optimization_data")
OUT=Path("supertrend_parameter_results")
STOP_ATR=1.5
TARGET_MOVE=0.03
HT_AMPLITUDE=2
# Change one Supertrend parameter at a time; baseline is the HA test's raw baseline.
VARIANTS={
    "BASELINE_ATR10_MULT3": (10,3.0),
    "ST_ATR10_MULT2_5": (10,2.5),
    "ST_ATR10_MULT3_5": (10,3.5),
    "ST_ATR7_MULT3": (7,3.0),
    "ST_ATR14_MULT3": (14,3.0),
}

def supertrend_direction(df, period, multiplier):
    a=bt.atr(df,period)
    hl2=(df.high+df.low)/2
    upper=hl2+multiplier*a
    lower=hl2-multiplier*a
    fu=upper.to_numpy(copy=True); fl=lower.to_numpy(copy=True)
    close=df.close.to_numpy()
    direction=np.ones(len(df),dtype=int)
    for i in range(1,len(df)):
        if not np.isfinite(fu[i-1]) or not np.isfinite(fl[i-1]) or not np.isfinite(a.iloc[i]):
            direction[i]=direction[i-1]
            continue
        if upper.iloc[i] < fu[i-1] or close[i-1] > fu[i-1]: fu[i]=upper.iloc[i]
        else: fu[i]=fu[i-1]
        if lower.iloc[i] > fl[i-1] or close[i-1] < fl[i-1]: fl[i]=lower.iloc[i]
        else: fl[i]=fl[i-1]
        if direction[i-1] == -1:
            direction[i]=1 if close[i] > fu[i] else -1
        else:
            direction[i]=-1 if close[i] < fl[i] else 1
    return pd.Series(direction,index=df.index)

def prepare_variant(real, st_period, st_mult):
    out=real.copy()
    out["st"]=supertrend_direction(real,st_period,st_mult)
    out["ht"]=bt.halftrend(real,HT_AMPLITUDE)
    # Keep stop sizing fixed at ATR(10) so only the Supertrend inputs change.
    out["atr"]=bt.atr(real,10)
    out["st_flip"]=out.st.ne(out.st.shift(1))
    out["ht_flip"]=out.ht.ne(out.ht.shift(1))
    out["long"]=(out.st==1)&(out.ht==1)&out.st_flip&out.ht_flip
    out["short"]=(out.st==-1)&(out.ht==-1)&out.st_flip&out.ht_flip
    return out

def simulate(df,symbol,side,tf,variant):
    signals=df.long.to_numpy() if side=="LONG" else df.short.to_numpy()
    sign=1 if side=="LONG" else -1
    rows=[]; i=1; n=len(df)
    while i<n-1:
        if not signals[i] or not np.isfinite(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
            i+=1; continue
        entry_i=i+1
        entry=float(df.open.iloc[entry_i])
        risk=STOP_ATR*float(df.atr.iloc[i])
        if entry<=0 or risk<=0:
            i+=1; continue
        stop=entry-sign*risk
        target=entry*(1+sign*TARGET_MOVE)
        outcome="UNRESOLVED"; exit_i=n-1
        for j in range(entry_i,n):
            hi=float(df.high.iloc[j]); lo=float(df.low.iloc[j])
            stop_hit=(lo<=stop) if sign==1 else (hi>=stop)
            target_hit=(hi>=target) if sign==1 else (lo<=target)
            if stop_hit:
                outcome="LOSS"; exit_i=j; break
            if target_hit:
                outcome="WIN"; exit_i=j; break
        rows.append({"symbol":symbol,"side":side,"timeframe":tf,"variant":variant,
          "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[entry_i].isoformat(),
          "resolution_time":df.timestamp.iloc[exit_i].isoformat(),"entry":entry,"stop":stop,
          "target":target,"outcome":outcome,"bars_to_resolution":exit_i-entry_i})
        i=exit_i+1 if outcome!="UNRESOLVED" else n
    return rows

def summarize(rows):
    d=pd.DataFrame(rows)
    if d.empty:
        return {"signals":0,"wins":0,"losses":0,"unresolved":0,"resolved":0,"win_rate_pct":None}
    wins=int((d.outcome=="WIN").sum()); losses=int((d.outcome=="LOSS").sum())
    unresolved=int((d.outcome=="UNRESOLVED").sum()); resolved=wins+losses
    return {"signals":len(d),"wins":wins,"losses":losses,"unresolved":unresolved,"resolved":resolved,
      "win_rate_pct":round(wins/resolved*100,2) if resolved else None,
      "target_hit_rate_all_signals_pct":round(wins/len(d)*100,2),
      "avg_bars_to_resolution":round(float(d[d.outcome!="UNRESOLVED"].bars_to_resolution.mean()),2) if resolved else None}

def main():
    universe=json.loads((DATA/"universe_current.json").read_text())
    allrows=[]; results={}
    for side,tf,minutes in [("SHORT","15m",15),("LONG","45m",45)]:
        for variant,(period,mult) in VARIANTS.items():
            subset=[]
            for item in universe:
                path=DATA/f'{item["file_symbol"]}_15m.csv'
                if not path.exists(): continue
                raw=pd.read_csv(path)
                raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
                raw=raw.sort_values("timestamp").reset_index(drop=True)
                if minutes==45: raw=bt.resample_ohlcv(raw,45)
                if len(raw)<100: continue
                df=prepare_variant(raw,period,mult)
                subset.extend(simulate(df,item["symbol"],side,tf,variant))
            results[f"{side}_{tf}_{variant}"]=summarize(subset)
            allrows.extend(subset)
            print(f"{side}_{tf}_{variant}",json.dumps(results[f"{side}_{tf}_{variant}"],ensure_ascii=False),flush=True)
    OUT.mkdir(parents=True,exist_ok=True)
    trades=pd.DataFrame(allrows)
    trades.to_csv(OUT/"supertrend_parameter_trades.csv",index=False)
    if not trades.empty:
        trades["month"]=pd.to_datetime(trades.resolution_time,utc=True).dt.strftime("%Y-%m")
        monthly=[]
        for (side,tf,var,month),g in trades.groupby(["side","timeframe","variant","month"]):
            monthly.append({"side":side,"timeframe":tf,"variant":var,"month":month,**summarize(g.to_dict("records"))})
        pd.DataFrame(monthly).to_csv(OUT/"supertrend_parameter_monthly.csv",index=False)
    settings={"history_days":180,"universe":"BTC plus dynamic top 15 Kraken crypto perpetuals by current 24h quote volume",
      "timeframes":{"SHORT":"15m","LONG":"45m"},"candles":"standard real OHLC only",
      "signal":"strict simultaneous Supertrend and HalfTrend direction flip on closed candle",
      "entry":"next real-market candle open","supertrend_variants":{k:{"atr_period":v[0],"multiplier":v[1]} for k,v in VARIANTS.items()},
      "halftrend_amplitude":HT_AMPLITUDE,"stop":"1.5 x standard ATR(10), fixed across variants",
      "success":"30% gross return on margin at 10x leverage, equivalent to 3% favorable underlying price move before stop; before fees and slippage",
      "same_candle_tie":"stop first","btc_alignment":"none","overlap":"one open trade per symbol",
      "caveats":["Dynamic current-volume universe has survivorship/universe-selection bias.","No funding, liquidation, fees, slippage or fill simulation.",
      "HalfTrend implementation is carried over from prior research and should be parity-checked against the chosen TradingView implementation."]}
    (OUT/"supertrend_parameter_summary.json").write_text(json.dumps({"settings":settings,"results":results},indent=2,ensure_ascii=False))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
