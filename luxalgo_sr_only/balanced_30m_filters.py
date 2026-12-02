#!/usr/bin/env python3
"""Balanced 30m LuxAlgo filter ablation; no external directional indicators."""
import json, time
from pathlib import Path
import numpy as np
import pandas as pd
import backtest as bt

DAYS=30
TARGET=0.03
VARIANTS=["BASE","BODY_60","BODY_60_VOL_13","BODY_60_VOL_13_ATR_P30"]

def add_features(frame):
    x=frame.copy()
    body=(x.close-x.open).abs()
    span=(x.high-x.low).replace(0,np.nan)
    x["body_ratio"]=(body/span).fillna(0)
    x["vol_avg20"]=x.volume.rolling(20,min_periods=20).mean()
    x["vol_ratio"]=x.volume/x.vol_avg20.replace(0,np.nan)
    prev=x.close.shift()
    tr=pd.concat([x.high-x.low,(x.high-prev).abs(),(x.low-prev).abs()],axis=1).max(axis=1)
    atr=tr.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["atr_pct"]=atr/x.close*100
    threshold=x.atr_pct.rolling(20*48,min_periods=20*24).quantile(.30)
    x["atr_ok"]=x.atr_pct>=threshold
    return x

def apply_variant(frame, variant):
    x=frame.copy()
    if variant in ("BODY_60","BODY_60_VOL_13","BODY_60_VOL_13_ATR_P30"):
        # Candle body must dominate the full range; for both directions.
        ok=x.body_ratio>=.60
        for e in ("BREAKOUT","TEST","RETEST","REJECTION"):
            x[e+"_LONG"]=x[e+"_LONG"] & ok
            x[e+"_SHORT"]=x[e+"_SHORT"] & ok
    if variant in ("BODY_60_VOL_13","BODY_60_VOL_13_ATR_P30"):
        ok=x.vol_ratio>=1.30
        for e in ("BREAKOUT","TEST","RETEST","REJECTION"):
            x[e+"_LONG"]=x[e+"_LONG"] & ok
            x[e+"_SHORT"]=x[e+"_SHORT"] & ok
    if variant=="BODY_60_VOL_13_ATR_P30":
        ok=x.atr_ok.fillna(False)
        for e in ("BREAKOUT","TEST","RETEST","REJECTION"):
            x[e+"_LONG"]=x[e+"_LONG"] & ok
            x[e+"_SHORT"]=x[e+"_SHORT"] & ok
    return x

def main():
    out=Path("luxalgo_30m_balanced_results"); out.mkdir(exist_ok=True)
    end=int(time.time()); start=end-DAYS*86400
    selected=bt.universe(15); rows=[]; meta=[]
    for t in selected:
        sym=t["symbol"].upper()
        raw=bt.download_1m(sym,start,end)
        coverage=(raw.timestamp.iloc[-1]-raw.timestamp.iloc[0]).total_seconds()/86400 if len(raw)>1 else 0
        if len(raw)<DAYS*1440*.85:
            print(f"SKIP {sym} history={coverage:.1f}d",flush=True); continue
        frame=bt.resample(raw,30)
        frame=bt.map_mtf_events(frame,raw,120)
        if frame is None: continue
        frame=add_features(frame)
        meta.append({"symbol":sym,"candles_1m":len(raw),"coverage_days":round(coverage,2)})
        for variant in VARIANTS:
            vf=apply_variant(frame,variant)
            for event in ("BREAKOUT","TEST","RETEST","REJECTION","ALL"):
                ef=vf.copy()
                if event=="ALL":
                    ef["ALL_LONG"]=ef.BREAKOUT_LONG|ef.TEST_LONG|ef.RETEST_LONG|ef.REJECTION_LONG
                    ef["ALL_SHORT"]=ef.BREAKOUT_SHORT|ef.TEST_SHORT|ef.RETEST_SHORT|ef.REJECTION_SHORT
                rows.extend([{**r,"variant":variant} for r in bt.simulate(ef,sym,"30m",event,TARGET)])
        print(f"DONE {sym} {len(frame)} 30m bars",flush=True)
        time.sleep(.1)
    trades=pd.DataFrame(rows)
    trades.to_csv(out/"trades.csv",index=False)
    results=[]
    for (v,e),g in trades.groupby(["variant","event"]):
        resolved=g[g.outcome.isin(["WIN","LOSS"])]
        wins=int((resolved.outcome=="WIN").sum()); losses=int((resolved.outcome=="LOSS").sum())
        results.append({"variant":v,"event":e,"trades":len(g),"resolved":len(resolved),
          "wins":wins,"losses":losses,"unresolved":int((g.outcome=="UNRESOLVED").sum()),
          "win_rate_pct":round(wins/len(resolved)*100,2) if len(resolved) else None})
    pd.DataFrame(results).to_csv(out/"summary.csv",index=False)
    (out/"metadata.json").write_text(json.dumps({"days":DAYS,"chart_timeframe":"30m",
      "detection_timeframe":"120m","target_stop_price_move_pct":3,
      "leverage":10,"margin_return_target_pct":30,"universe":meta,
      "variants":VARIANTS,"rules":{
       "BODY_60":"signal candle body / high-low >= 0.60",
       "BODY_60_VOL_13":"plus signal candle volume >= 1.30 x rolling 20-bar average",
       "BODY_60_VOL_13_ATR_P30":"plus ATR(14)/close >= rolling 30th percentile over 20 days"},
      "caveats":["Causal OHLCV reconstruction, not official LuxAlgo Pine runtime",
       "Fees, funding, spread, slippage and liquidation excluded",
       "Unresolved trades excluded from win-rate denominator",
       "Current top-volume universe introduces survivorship bias"]},indent=2))
    print("OUTPUT_READY",flush=True)

if __name__=="__main__": main()

# Trigger experiment workflow after adding its workflow definition.

# Re-trigger the balanced filter backtest workflow.
