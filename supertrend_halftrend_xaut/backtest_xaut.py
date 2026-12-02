#!/usr/bin/env python3
"""Single-instrument XAUT Kraken Futures Supertrend + HalfTrend regime backtest."""
import json, time
from pathlib import Path
import pandas as pd
import requests
import backtest_four_way as bt

BASE="https://futures.kraken.com"
SYMBOL="PF_XAUTUSD"
DAYS=180
REGIME_DAYS=30
MIN_SHARE=0.70
MIN_RETURN=0.02  # Gold regime threshold: 2% over 30d, not crypto's 8%.

def get(url, params=None):
    r=requests.get(url,params=params,timeout=30,headers={"Accept":"application/json"})
    r.raise_for_status()
    obj=r.json()
    if obj.get("result")=="error": raise RuntimeError(str(obj))
    return obj

def download(out):
    end=int(time.time()); start=end-DAYS*86400; step=900
    cursor=start; rows=[]; seen=set()
    while cursor<end:
        if cursor in seen: raise RuntimeError("XAUT candle pagination stalled")
        seen.add(cursor)
        obj=get(f"{BASE}/api/charts/v1/trade/{SYMBOL}/15m",{"from":cursor,"to":end})
        batch=obj.get("candles",[])
        if not batch: break
        page=[]
        for c in batch:
            ms=c.get("time")
            if ms is None: continue
            ts=int(ms)//1000
            if start<=ts<=end:
                page.append({"timestamp":pd.to_datetime(int(ms),unit="ms",utc=True),
                  "open":float(c["open"]),"high":float(c["high"]),
                  "low":float(c["low"]),"close":float(c["close"]),
                  "volume":float(c.get("volume",0) or 0)})
        rows.extend(page)
        last=max((int(z["timestamp"].timestamp()) for z in page),default=None)
        if last is None or last>=end-step: break
        cursor=last+step
        time.sleep(.12)
        if len(batch)<2000 and not obj.get("more_candles",False): break
    df=pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp")
    expected=DAYS*96
    if len(df)<expected*.90:
        raise RuntimeError(f"Incomplete XAUT 15m history: {len(df)}/{expected}")
    out.mkdir(parents=True,exist_ok=True)
    df.to_csv(out/"XAUT_15m.csv",index=False)
    (out/"instrument.json").write_text(json.dumps({"symbol":SYMBOL,"days":DAYS,"candles":len(df)},indent=2))
    print(f"Downloaded {len(df)} XAUT 15m candles",flush=True)

def choose_windows(raw):
    x=raw.set_index("timestamp").close.resample("1D").last().dropna().to_frame()
    x["ema50"]=x.close.ewm(span=50,adjust=False,min_periods=50).mean()
    candidates={"bull":[],"bear":[]}
    for end in range(REGIME_DAYS,len(x)+1):
        w=x.iloc[end-REGIME_DAYS:end]
        if len(w)!=REGIME_DAYS or w.ema50.isna().any(): continue
        ret=float(w.close.iloc[-1]/w.close.iloc[0]-1)
        up=float((w.close>w.ema50).mean()); down=float((w.close<w.ema50).mean())
        slope=float(w.ema50.iloc[-1]/w.ema50.iloc[0]-1)
        if up>=MIN_SHARE and slope>0 and ret>=MIN_RETURN:
            candidates["bull"].append((w.index[0],w.index[-1]+pd.Timedelta(days=1),ret,up,slope))
        if down>=MIN_SHARE and slope<0 and ret<=-MIN_RETURN:
            candidates["bear"].append((w.index[0],w.index[-1]+pd.Timedelta(days=1),ret,down,slope))
    chosen={}
    for side in ("bull","bear"):
        if not candidates[side]:
            raise RuntimeError(f"No qualifying XAUT {side} 30-day regime in 180d history; criteria not relaxed.")
        chosen[side]=candidates[side][-1]
    return chosen

def run_window(raw,start,end,side):
    trades=[]; summaries={}
    for tf,mins in [("15m",15),("30m",30),("45m",45),("1h",60)]:
        z=raw[(raw.timestamp>=start)&(raw.timestamp<end)].copy()
        if mins>15: z=bt.resample_ohlcv(z,mins)
        if len(z)<100:
            summaries[tf]={"trades":0,"note":"insufficient candles"}
            continue
        df=bt.prepare(z)
        longs,shorts=bt.build_signals(df,True)
        sign=1 if side=="LONG" else -1
        wanted=longs if sign==1 else shorts
        out=[]; i=1; n=len(df)
        while i<n-1:
            if not wanted[i] or not pd.notna(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
                i+=1; continue
            ei=i+1; entry=float(df.open.iloc[ei]); risk=bt.STOP_ATR*float(df.atr.iloc[i])
            if entry<=0 or risk<=0: i+=1; continue
            stop=entry-sign*risk; target=entry*(1+sign*bt.TARGET_PRICE_MOVE)
            xi=None; xp=None; reason=None
            for k in range(ei,n):
                hi=float(df.high.iloc[k]); lo=float(df.low.iloc[k])
                sh=(lo<=stop) if sign==1 else (hi>=stop)
                th=(hi>=target) if sign==1 else (lo<=target)
                if sh: xi=k; xp=stop; reason="SL"; break
                if th: xi=k; xp=target; reason="TP"; break
            if xi is None: xi=n-1; xp=float(df.close.iloc[-1]); reason="EOD"
            gross=sign*(xp-entry)/entry
            net=(gross-bt.ROUND_TRIP_COST)*bt.LEVERAGE
            out.append({"symbol":SYMBOL,"timeframe":tf,"side":side,
              "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
              "exit_time":df.timestamp.iloc[xi].isoformat(),"entry":entry,"exit":xp,
              "stop":stop,"target":target,"exit_reason":reason,
              "gross_price_return_pct":gross*100,"net_margin_return_pct":net*100})
            i=xi+1
        summaries[tf]=bt.metrics(out); trades.extend(out)
    return summaries,trades

def main():
    root=Path("data"); root.mkdir(exist_ok=True)
    download(root)
    raw=pd.read_csv(root/"XAUT_15m.csv")
    raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
    windows=choose_windows(raw)
    out=Path("results"); out.mkdir(exist_ok=True)
    manifest={}
    alltrades=[]
    for regime,side in (("bull","LONG"),("bear","SHORT")):
        start,end,ret,share,slope=windows[regime]
        metrics,trades=run_window(raw,start,end,side)
        manifest[regime]={"side":side,"start_utc":start.isoformat(),
          "end_utc_exclusive":end.isoformat(),"xaut_return_pct":round(ret*100,2),
          "days_on_correct_side_of_ema50_pct":round(share*100,2),
          "ema50_slope_pct":round(slope*100,2),"results":metrics}
        alltrades.extend(trades)
    pd.DataFrame(alltrades).to_csv(out/"xaut_trades.csv",index=False)
    summary={"instrument":SYMBOL,"history_days":DAYS,
      "regime_rule":{"window_days":30,"daily_ema":50,"min_days_correct_side_pct":70,
        "minimum_absolute_30d_return_pct":2,"selection":"most recent qualifying window; no performance-based selection"},
      "settings":{"supertrend_atr":10,"supertrend_multiplier":3,"halftrend_amplitude":2,
        "strict_simultaneous_flips":True,"stop_atr":1.5,"leverage":10,
        "target_net_margin_pct":30,"fee_per_side_pct":0.04,"slippage_per_side_pct":0.02,
        "entry":"next candle open","same_candle_tie":"stop first","one_position_at_a_time":True},
      "windows":manifest,"caveats":["Returns are summed trade margin returns, not compounded account growth.",
        "Funding, liquidation and actual exchange fill simulation are excluded.",
        "HalfTrend implementation parity with the exact TradingView script is not independently verified."]}
    (out/"xaut_summary.json").write_text(json.dumps(summary,indent=2,ensure_ascii=False))
    print(json.dumps(manifest,indent=2,ensure_ascii=False),flush=True)

if __name__=="__main__": main()
