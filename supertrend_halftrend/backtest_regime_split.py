#!/usr/bin/env python3
"""Regime-separated 30d Kraken Futures Supertrend/HalfTrend backtests."""
import argparse, json
from pathlib import Path
import pandas as pd
import backtest_four_way as bt

DAYS=30
MIN_REGIME_SHARE=0.70
MIN_RETURN=0.08

def choose_windows(data_dir):
    p=Path(data_dir)/"BTC_15m.csv"
    x=pd.read_csv(p)
    x["timestamp"]=pd.to_datetime(x.timestamp,utc=True)
    daily=(x.set_index("timestamp").close.resample("1D").last().dropna().rename("close").to_frame())
    daily["ema50"]=daily.close.ewm(span=50,adjust=False,min_periods=50).mean()
    rows=[]
    for end in range(DAYS, len(daily)+1):
        w=daily.iloc[end-DAYS:end]
        if len(w)!=DAYS or w.ema50.isna().any(): continue
        ret=float(w.close.iloc[-1]/w.close.iloc[0]-1)
        above=float((w.close>w.ema50).mean())
        below=float((w.close<w.ema50).mean())
        slope=float(w.ema50.iloc[-1]/w.ema50.iloc[0]-1)
        if above>=MIN_REGIME_SHARE and slope>0 and ret>=MIN_RETURN:
            rows.append(("bull",w.index[0],w.index[-1]+pd.Timedelta(days=1),ret,above,slope))
        if below>=MIN_REGIME_SHARE and slope<0 and ret<=-MIN_RETURN:
            rows.append(("bear",w.index[0],w.index[-1]+pd.Timedelta(days=1),ret,below,slope))
    chosen={}
    for side in ("bull","bear"):
        candidates=[r for r in rows if r[0]==side]
        if not candidates:
            raise RuntimeError(f"No qualifying {side} 30-day BTC regime found in downloaded history; refusing to cherry-pick weaker dates.")
        chosen[side]=candidates[-1]
    return chosen

def simulate_one(df,symbol,tf,side):
    longs,shorts=bt.build_signals(df,True)
    wanted=longs if side=="LONG" else shorts
    sign=1 if side=="LONG" else -1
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
        out.append({"symbol":symbol,"timeframe":tf,"mode":"strict","side":side,
          "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
          "exit_time":df.timestamp.iloc[xi].isoformat(),"entry":entry,"exit":xp,"stop":stop,"target":target,
          "exit_reason":reason,"gross_price_return_pct":gross*100,"net_margin_return_pct":net*100})
        i=xi+1
    return out

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--data-dir",default="data")
    ap.add_argument("--output-dir",default="regime_results")
    a=ap.parse_args()
    root=Path(a.data_dir); outroot=Path(a.output_dir); outroot.mkdir(parents=True,exist_ok=True)
    universe=json.loads((root/"universe_current.json").read_text())
    windows=choose_windows(root)
    manifest={}
    configs=[("15m",15),("30m",30),("45m",45),("1h",60)]
    for regime,side in (("bull","LONG"),("bear","SHORT")):
        _,start,end,ret,share,slope=windows[regime]
        trades=[]; results={}
        for tf,minutes in configs:
            group=[]
            for item in universe:
                src=root/f'{item["file_symbol"]}_15m.csv'
                raw=pd.read_csv(src)
                raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
                raw=raw[(raw.timestamp>=start)&(raw.timestamp<end)].copy()
                if minutes>15: raw=bt.resample_ohlcv(raw,minutes)
                if len(raw)<100: continue
                df=bt.prepare(raw)
                group.extend(simulate_one(df,item["symbol"],tf,side))
            results[f"{tf}_strict_{side.lower()}"]=bt.metrics(group)
            trades.extend(group)
        pd.DataFrame(trades).to_csv(outroot/f"{regime}_{side.lower()}_trades.csv",index=False)
        manifest[regime]={"side":side,"start_utc":start.isoformat(),"end_utc_exclusive":end.isoformat(),
          "btc_return_pct":round(ret*100,2),"days_in_regime_pct":round(share*100,2),
          "ema50_slope_pct":round(slope*100,2),"results":results}
    (outroot/"regime_summary.json").write_text(json.dumps({
      "selection_rule":{"window_days":DAYS,"daily_ema":50,"minimum_days_on_correct_side_pct":MIN_REGIME_SHARE*100,
        "minimum_btc_return_pct":MIN_RETURN*100,"selection":"most recent qualifying window; no performance-based ranking"},
      "settings":{"universe":"current top 15 Kraken crypto perpetuals by 24h quote volume plus BTC",
        "signal":"strict simultaneous Supertrend/HalfTrend flip","supertrend_atr":10,"supertrend_multiplier":3,
        "halftrend_amplitude":2,"stop_atr":1.5,"leverage":10,"target_net_margin_pct":30,
        "fee_per_side_pct":0.04,"slippage_per_side_pct":0.02,"entry":"next candle open",
        "same_candle_tie":"stop first","btc_signal_alignment_filter":"none"},
      "windows":manifest,"caveat":"Returns are summed per-trade margin returns, not compounded account returns. Universe survivorship bias and approximate HalfTrend parity remain."},
      indent=2,ensure_ascii=False))
    print(json.dumps(manifest,indent=2,ensure_ascii=False),flush=True)

if __name__=="__main__": main()
