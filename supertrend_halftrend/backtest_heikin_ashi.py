#!/usr/bin/env python3
"""Compare raw vs Heikin-Ashi inputs for Supertrend and HalfTrend independently."""
import json
from pathlib import Path
import pandas as pd
import numpy as np
import backtest_four_way as bt

DATA=Path("optimization_data")
OUT=Path("heikin_ashi_results")
STOP_ATR=1.5
TARGET_MOVE=0.10
LEVERAGE=10.0

def heikin_ashi(df):
    x=df.copy()
    ha_close=(df.open.astype(float)+df.high.astype(float)+df.low.astype(float)+df.close.astype(float))/4
    ha_open=np.empty(len(df),dtype=float)
    if len(df):
        ha_open[0]=(float(df.open.iloc[0])+float(df.close.iloc[0]))/2
        for i in range(1,len(df)):
            ha_open[i]=(ha_open[i-1]+float(ha_close.iloc[i-1]))/2
    x["open"]=ha_open
    x["close"]=ha_close.to_numpy()
    x["high"]=pd.concat([df.high.reset_index(drop=True),pd.Series(ha_open),ha_close.reset_index(drop=True)],axis=1).max(axis=1).to_numpy()
    x["low"]=pd.concat([df.low.reset_index(drop=True),pd.Series(ha_open),ha_close.reset_index(drop=True)],axis=1).min(axis=1).to_numpy()
    return x

def prepare_variant(real, variant):
    ha=heikin_ashi(real)
    st_input=ha if variant in ("BOTH_HA","ST_HA_ONLY") else real
    ht_input=ha if variant in ("BOTH_HA","HT_HA_ONLY") else real
    st,_=bt.supertrend(st_input)
    ht=bt.halftrend(ht_input)
    out=real.copy()
    out["atr"]=bt.atr(real)  # real-market ATR for stop sizing
    out["st"]=st.to_numpy()
    out["ht"]=ht.to_numpy()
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
        ei=i+1
        entry=float(df.open.iloc[ei])
        risk=STOP_ATR*float(df.atr.iloc[i])
        if entry<=0 or risk<=0:
            i+=1; continue
        stop=entry-sign*risk
        target=entry*(1+sign*TARGET_MOVE)
        outcome="UNRESOLVED"; exit_i=n-1
        for j in range(ei,n):
            hi=float(df.high.iloc[j]); lo=float(df.low.iloc[j])
            stop_hit=(lo<=stop) if sign==1 else (hi>=stop)
            target_hit=(hi>=target) if sign==1 else (lo<=target)
            if stop_hit:
                outcome="LOSS"; exit_i=j; break
            if target_hit:
                outcome="WIN"; exit_i=j; break
        rows.append({"symbol":symbol,"side":side,"timeframe":tf,"variant":variant,
          "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
          "resolution_time":df.timestamp.iloc[exit_i].isoformat(),"entry":entry,"stop":stop,
          "target":target,"outcome":outcome,"bars_to_resolution":exit_i-ei})
        i=exit_i+1 if outcome!="UNRESOLVED" else n
    return rows

def summarize(rows):
    d=pd.DataFrame(rows)
    if d.empty:
        return {"signals":0,"wins":0,"losses":0,"unresolved":0,"resolved":0,"win_rate_pct":None,"target_hit_rate_all_signals_pct":None}
    wins=int((d.outcome=="WIN").sum()); losses=int((d.outcome=="LOSS").sum()); unresolved=int((d.outcome=="UNRESOLVED").sum())
    resolved=wins+losses
    return {"signals":len(d),"wins":wins,"losses":losses,"unresolved":unresolved,"resolved":resolved,
      "win_rate_pct":round(wins/resolved*100,2) if resolved else None,
      "target_hit_rate_all_signals_pct":round(wins/len(d)*100,2),
      "avg_bars_to_resolution":round(float(d[d.outcome!="UNRESOLVED"].bars_to_resolution.mean()),2) if resolved else None}

def main():
    universe=json.loads((DATA/"universe_current.json").read_text())
    variants=["BASELINE_RAW","BOTH_HA","ST_HA_ONLY","HT_HA_ONLY"]
    allrows=[]; results={}
    for side,tf,minutes in [("SHORT","15m",15),("LONG","45m",45)]:
        for variant in variants:
            subset=[]
            for item in universe:
                path=DATA/f'{item["file_symbol"]}_15m.csv'
                if not path.exists(): continue
                raw=pd.read_csv(path)
                raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
                raw=raw.sort_values("timestamp").reset_index(drop=True)
                if minutes==45: raw=bt.resample_ohlcv(raw,45)
                if len(raw)<100: continue
                df=prepare_variant(raw,variant)
                subset.extend(simulate(df,item["symbol"],side,tf,variant))
            key=f"{side}_{tf}_{variant}"
            results[key]=summarize(subset)
            allrows.extend(subset)
            print(key,json.dumps(results[key],ensure_ascii=False),flush=True)
    OUT.mkdir(parents=True,exist_ok=True)
    trades=pd.DataFrame(allrows)
    trades.to_csv(OUT/"heikin_ashi_trades.csv",index=False)
    if not trades.empty:
        trades["month"]=pd.to_datetime(trades.resolution_time,utc=True).dt.strftime("%Y-%m")
        monthly=[]
        for (side,tf,var,month),g in trades.groupby(["side","timeframe","variant","month"]):
            monthly.append({"side":side,"timeframe":tf,"variant":var,"month":month,**summarize(g.to_dict("records"))})
        pd.DataFrame(monthly).to_csv(OUT/"heikin_ashi_monthly.csv",index=False)
    settings={"history_days":180,"universe":"BTC plus dynamic top 15 Kraken crypto perpetuals by current 24h quote volume",
      "timeframes":{"SHORT":"15m","LONG":"45m"},"signal":"strict simultaneous Supertrend and HalfTrend direction flip on closed candle",
      "entry":"next real-market candle open","supertrend_atr_period":10,"supertrend_multiplier":3.0,
      "halftrend_amplitude":2,"stop":"1.5 real-market ATR from entry","success":"10% real price move before stop",
      "variants":{"BASELINE_RAW":"both indicators use standard OHLC","BOTH_HA":"both indicators use Heikin-Ashi OHLC",
       "ST_HA_ONLY":"Supertrend uses Heikin-Ashi; HalfTrend uses standard OHLC",
       "HT_HA_ONLY":"Supertrend uses standard OHLC; HalfTrend uses Heikin-Ashi"},
      "evaluation":"all entries, stops, targets and outcomes use real exchange OHLC; Heikin-Ashi prices are used only to calculate indicator states",
      "same_candle_tie":"stop first","btc_alignment":"none","overlap":"one open trade per symbol",
      "caveats":["Dynamic current-volume universe has survivorship/universe-selection bias.","No funding, liquidation or fill simulation.",
      "HalfTrend implementation is unchanged from prior research script and should be parity-checked against the selected TradingView implementation."]}
    (OUT/"heikin_ashi_summary.json").write_text(json.dumps({"settings":settings,"results":results},indent=2,ensure_ascii=False))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
