#!/usr/bin/env python3
"""Compare three independent entry-timing confirmations for strict Supertrend + HalfTrend."""
import json, math
from pathlib import Path
import pandas as pd
import numpy as np
import backtest_four_way as bt

DATA=Path("optimization_data")
OUT=Path("entry_indicator_results")
STOP_ATR=1.5
TARGET_MOVE=0.10 + bt.ROUND_TRIP_COST  # >=100% net margin return at 10x after estimated round-trip costs
LEVERAGE=10.0
COST=bt.ROUND_TRIP_COST

def indicators(df):
    c=df.close.astype(float); h=df.high.astype(float); l=df.low.astype(float)
    # Stochastic (14, 3, 3): %K / %D crossover from an extreme zone.
    lo=l.rolling(14,min_periods=14).min(); hi=h.rolling(14,min_periods=14).max()
    raw=100*(c-lo)/(hi-lo).replace(0,np.nan)
    k=raw.rolling(3,min_periods=3).mean(); d=k.rolling(3,min_periods=3).mean()
    df["stoch_k"]=k; df["stoch_d"]=d
    df["stoch_long"]=(k.shift(1)<=d.shift(1))&(k>d)&(k.shift(1)<20)
    df["stoch_short"]=(k.shift(1)>=d.shift(1))&(k<d)&(k.shift(1)>80)
    # Williams %R (14): reclaim -80 for long / lose -20 for short.
    wr=-100*(hi-c)/(hi-lo).replace(0,np.nan)
    df["williams_r"]=wr
    df["will_long"]=(wr.shift(1)<=-80)&(wr>-80)
    df["will_short"]=(wr.shift(1)>=-20)&(wr< -20)
    # Ehlers Fisher Transform (9), recursively smoothed and signal-line cross.
    n=9; mid=(h+l)/2; roll_lo=mid.rolling(n,min_periods=n).min(); roll_hi=mid.rolling(n,min_periods=n).max()
    x=np.zeros(len(df),dtype=float); fish=np.zeros(len(df),dtype=float); valid=(roll_hi-roll_lo).to_numpy()
    m=mid.to_numpy()
    for i in range(len(df)):
        if i<n-1 or not np.isfinite(valid[i]) or valid[i]==0:
            x[i]=0.0; fish[i]=0.0; continue
        prev=x[i-1] if i else 0.0
        v=2*((m[i]-roll_lo.iloc[i])/valid[i]-0.5)
        x[i]=max(-0.999,min(0.999,0.33*v+0.67*prev))
        p=fish[i-1] if i else 0.0
        fish[i]=0.5*math.log((1+x[i])/(1-x[i]))+0.5*p
    f=pd.Series(fish,index=df.index); sig=f.shift(1)
    df["fisher"]=f; df["fisher_signal"]=sig
    df["fisher_long"]=(f.shift(1)<=sig.shift(1))&(f>sig)
    df["fisher_short"]=(f.shift(1)>=sig.shift(1))&(f<sig)
    return df

def run_symbol(df,symbol,side,tf,variant):
    longs,shorts=bt.build_signals(df,True)
    base=longs if side=="LONG" else shorts
    extra={"BASELINE":None,"STOCHASTIC":"stoch_long" if side=="LONG" else "stoch_short",
           "WILLIAMS_R":"will_long" if side=="LONG" else "will_short",
           "FISHER":"fisher_long" if side=="LONG" else "fisher_short"}[variant]
    gate=np.ones(len(df),dtype=bool) if extra is None else df[extra].fillna(False).to_numpy()
    sign=1 if side=="LONG" else -1
    rows=[]; i=1; n=len(df)
    while i<n-1:
        if not base[i] or not gate[i] or not np.isfinite(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
            i+=1; continue
        ei=i+1; entry=float(df.open.iloc[ei]); risk=STOP_ATR*float(df.atr.iloc[i])
        if entry<=0 or risk<=0: i+=1; continue
        stop=entry-sign*risk; target=entry*(1+sign*TARGET_MOVE)
        outcome="CENSORED"; exit_i=n-1
        for j in range(ei,n):
            hi=float(df.high.iloc[j]); lo=float(df.low.iloc[j])
            stop_hit=(lo<=stop) if sign==1 else (hi>=stop)
            target_hit=(hi>=target) if sign==1 else (lo<=target)
            if stop_hit: outcome="LOSS"; exit_i=j; break
            if target_hit: outcome="WIN"; exit_i=j; break
        rows.append({"symbol":symbol,"timeframe":tf,"side":side,"variant":variant,
          "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
          "resolution_time":df.timestamp.iloc[exit_i].isoformat(),"entry":entry,"stop":stop,
          "target_10pct_price_move":target,"outcome":outcome,
          "bars_to_resolution":exit_i-ei,
          "target_margin_return_gross_pct":TARGET_MOVE*LEVERAGE*100,
          "estimated_round_trip_cost_margin_pct":COST*LEVERAGE*100})
        # Do not overlap trades on the same symbol; after a target or stop, resume.
        i=exit_i+1 if outcome!="CENSORED" else n
    return rows

def summarize(rows):
    d=pd.DataFrame(rows)
    if d.empty: return {"signals":0,"wins":0,"losses":0,"unresolved":0,"win_rate_pct":None,"target_hit_rate_all_signals_pct":None}
    w=int((d.outcome=="WIN").sum()); loss=int((d.outcome=="LOSS").sum()); u=int((d.outcome=="CENSORED").sum())
    resolved=w+loss
    return {"signals":len(d),"wins":w,"losses":loss,"unresolved_at_data_end":u,
      "resolved_trades":resolved,"win_rate_pct":round(w/resolved*100,2) if resolved else None,
      "target_hit_rate_all_signals_pct":round(w/len(d)*100,2),
      "avg_bars_to_resolution":round(float(d[d.outcome!="CENSORED"].bars_to_resolution.mean()),2) if resolved else None}

def main():
    universe=json.loads((DATA/"universe_current.json").read_text())
    results={}; allrows=[]
    for side,tf,mins in [("SHORT","15m",15),("LONG","45m",45)]:
      for variant in ["BASELINE","STOCHASTIC","WILLIAMS_R","FISHER"]:
        rows=[]
        for item in universe:
          p=DATA/f'{item["file_symbol"]}_15m.csv'
          if not p.exists(): continue
          raw=pd.read_csv(p); raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
          raw=raw if mins==15 else bt.resample_ohlcv(raw,mins)
          if len(raw)<100: continue
          df=bt.prepare(raw); df=indicators(df)
          rows.extend(run_symbol(df,item["symbol"],side,tf,variant))
        key=f"{side}_{tf}_{variant}"; results[key]=summarize(rows); allrows.extend(rows)
        print(key,json.dumps(results[key],ensure_ascii=False),flush=True)
    OUT.mkdir(parents=True,exist_ok=True)
    trades=pd.DataFrame(allrows); trades.to_csv(OUT/"entry_indicator_trades.csv",index=False)
    monthly=[]
    if not trades.empty:
      trades["month"]=pd.to_datetime(trades.resolution_time,utc=True).dt.strftime("%Y-%m")
      for (side,tf,var,month),g in trades.groupby(["side","timeframe","variant","month"]):
        monthly.append({"side":side,"timeframe":tf,"variant":var,"month":month,**summarize(g.to_dict("records"))})
    pd.DataFrame(monthly).to_csv(OUT/"entry_indicator_monthly.csv",index=False)
    settings={"history_days":180,"universe":"BTC plus dynamically selected top 15 Kraken crypto perpetuals by current 24h quote volume",
      "timeframes":{"SHORT":"15m","LONG":"45m"},"base_signal":"strict simultaneous Supertrend and HalfTrend direction flip on closed candle",
      "entry":"next candle open","supertrend_atr_period":10,"supertrend_multiplier":3.0,"halftrend_amplitude":2,
      "stop":"1.5 ATR from entry, based on signal candle ATR","success":"price must move at least 10% in trade direction (100% gross margin return at 10x) before stop is touched",
      "same_candle_tie":"stop counted first","indicator_rules":{
        "STOCHASTIC":"14,3,3; %K/%D bullish cross from below 20 for long, bearish cross from above 80 for short",
        "WILLIAMS_R":"14; cross upward through -80 for long, downward through -20 for short",
        "FISHER":"Ehlers Fisher Transform length 9; Fisher crosses its one-bar signal line in trade direction"},
      "exit_management":"no take-profit order is modeled; reaching 10% is only a success classification. User controls profit-taking.",
      "costs":"fees/slippage excluded from the threshold classification; 10% is gross price movement. Costs can slightly reduce realized margin return.",
      "btc_alignment":"none","one_trade_per_symbol":"next trade considered only after prior signal resolves",
      "caveats":["Current-volume universe selection creates survivorship/universe-selection bias.",
      "No funding, liquidation, portfolio sizing, or exchange execution simulation.",
      "HalfTrend parity against a specific TradingView script is not independently verified.",
      "Unresolved trades at the data end are excluded from resolved win rate and separately reported."]}
    (OUT/"entry_indicator_summary.json").write_text(json.dumps({"settings":settings,"results":results},indent=2,ensure_ascii=False))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
