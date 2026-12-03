#!/usr/bin/env python3
"""KST + EMA200 + ADX filter comparison on Kraken USD perpetuals."""
import json, time
from pathlib import Path
import numpy as np
import pandas as pd
import backtest as bt

DAYS=30
TOP=15
TIMEFRAMES=(60,)
ROC_PERIODS=(10,15,20,30)
ROC_SMOOTH=(10,10,10,15)
ROC_WEIGHTS=(1,2,3,4)
SIGNAL_LENGTH=9
ATR_LENGTH=14
ATR_MULT=1.5
SWING_LEFT=5
SWING_RIGHT=5

def indicators(frame):
    x=frame.copy().reset_index(drop=True)
    kst=pd.Series(0.0,index=x.index)
    for p,s,w in zip(ROC_PERIODS,ROC_SMOOTH,ROC_WEIGHTS):
        roc=(x.close/x.close.shift(p)-1.0)*100.0
        kst += w*roc.rolling(s,min_periods=s).mean()
    x["ema200"]=x.close.ewm(span=200,adjust=False,min_periods=200).mean()
    up=x.high.diff()
    down=-x.low.diff()
    plus_dm=up.where((up>down)&(up>0),0.0)
    minus_dm=down.where((down>up)&(down>0),0.0)
    prev=x.close.shift(1)
    tr_adx=pd.concat([(x.high-x.low),(x.high-prev).abs(),(x.low-prev).abs()],axis=1).max(axis=1)
    atr_adx=tr_adx.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    plus_di=100*plus_dm.ewm(alpha=1/14,adjust=False,min_periods=14).mean()/atr_adx
    minus_di=100*minus_dm.ewm(alpha=1/14,adjust=False,min_periods=14).mean()/atr_adx
    dx=100*(plus_di-minus_di).abs()/(plus_di+minus_di).replace(0,np.nan)
    x["adx"]=dx.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["kst"]=kst
    x["kst_signal"]=kst.rolling(SIGNAL_LENGTH,min_periods=SIGNAL_LENGTH).mean()
    pk,ps=kst.shift(1),x.kst_signal.shift(1)
    x["long_signal"]=(pk<=ps)&(kst>x.kst_signal)
    x["short_signal"]=(pk>=ps)&(kst<x.kst_signal)
    prev=x.close.shift(1)
    tr=pd.concat([(x.high-x.low),(x.high-prev).abs(),(x.low-prev).abs()],axis=1).max(axis=1)
    x["atr"]=tr.ewm(alpha=1/ATR_LENGTH,adjust=False,min_periods=ATR_LENGTH).mean()
    # Pivot at p is only made available after SWING_RIGHT bars have closed.
    ph=x.high.shift(SWING_RIGHT).eq(x.high.shift(SWING_RIGHT).rolling(SWING_LEFT+SWING_RIGHT+1,min_periods=SWING_LEFT+SWING_RIGHT+1).max())
    pl=x.low.shift(SWING_RIGHT).eq(x.low.shift(SWING_RIGHT).rolling(SWING_LEFT+SWING_RIGHT+1,min_periods=SWING_LEFT+SWING_RIGHT+1).min())
    x["confirmed_swing_high"]=x.high.shift(SWING_RIGHT).where(ph)
    x["confirmed_swing_low"]=x.low.shift(SWING_RIGHT).where(pl)
    x["last_swing_high"]=x.confirmed_swing_high.ffill()
    x["last_swing_low"]=x.confirmed_swing_low.ffill()
    return x

def one_trade(x,symbol,tf,method,sig_i,side):
    n=len(x); ei=sig_i+1
    if ei>=n: return None,ei
    entry=float(x.open.iloc[ei]); atr=float(x.atr.iloc[sig_i])
    if not np.isfinite(entry) or entry<=0 or not np.isfinite(atr) or atr<=0: return None,sig_i+1
    if method in ("KST_EXIT","ATR_1.5R"):
        stop=entry-side*ATR_MULT*atr
    else:
        pivot=float(x.last_swing_low.iloc[sig_i]) if side==1 else float(x.last_swing_high.iloc[sig_i])
        stop=pivot if np.isfinite(pivot) else entry-side*ATR_MULT*atr
        if (side==1 and stop>=entry) or (side==-1 and stop<=entry):
            stop=entry-side*ATR_MULT*atr
    risk=abs(entry-stop)
    if risk<=0: return None,ei
    tp1=entry+side*risk
    tp2=entry+side*2*risk
    rem=1.0; pnl=0.0; tp1_hit=False; outcome="UNRESOLVED"; exit_i=n-1
    exit_reason="END_OF_DATA"
    for j in range(ei,n):
        hi=float(x.high.iloc[j]); lo=float(x.low.iloc[j])
        active_stop=entry if tp1_hit else stop
        stop_hit=(lo<=active_stop) if side==1 else (hi>=active_stop)
        tp1_touch=(hi>=tp1) if side==1 else (lo<=tp1)
        tp2_touch=(hi>=tp2) if side==1 else (lo<=tp2)
        # Conservative intrabar ordering: stop takes precedence; after TP1,
        # breakeven protection starts on the following candle.
        if stop_hit:
            pnl += rem*((active_stop-entry)*side)/entry
            rem=0.0; exit_i=j; exit_reason="BREAKEVEN" if tp1_hit else "STOP"
            break
        if not tp1_hit and tp1_touch:
            pnl += 0.5*((tp1-entry)*side)/entry
            rem=0.5; tp1_hit=True
            if method=="KST_EXIT":
                # Runner exits only on a confirmed opposite KST crossover.
                continue
            # TP2 is not credited on the TP1 candle; conservative sequencing.
            continue
        if tp1_hit and method!="KST_EXIT" and tp2_touch:
            pnl += rem*((tp2-entry)*side)/entry
            rem=0.0; exit_i=j; exit_reason="TP2"
            break
        if tp1_hit and method=="KST_EXIT":
            opposite=bool(x.short_signal.iloc[j]) if side==1 else bool(x.long_signal.iloc[j])
            if opposite:
                px=float(x.close.iloc[j])
                pnl += rem*((px-entry)*side)/entry
                rem=0.0; exit_i=j; exit_reason="OPPOSITE_KST"
                break
    if rem>0:
        outcome="UNRESOLVED"
        # Open runner marked at last close for transparent realized+unrealized accounting.
        px=float(x.close.iloc[-1])
        pnl += rem*((px-entry)*side)/entry
    else:
        outcome="WIN" if pnl>0 else "LOSS" if pnl<0 else "BREAKEVEN"
    row={"symbol":symbol,"timeframe":f"{tf}m","method":method,
         "side":"LONG" if side==1 else "SHORT","signal_time":x.timestamp.iloc[sig_i].isoformat(),
         "entry_time":x.timestamp.iloc[ei].isoformat(),"exit_time":x.timestamp.iloc[exit_i].isoformat(),
         "entry":entry,"initial_stop":stop,"tp1":tp1,"tp2":tp2,
         "tp1_hit":tp1_hit,"exit_reason":exit_reason,"outcome":outcome,
         "net_return_pct":round(pnl*100,6),"r_multiple":round(pnl*entry/risk,6),
         "bars_held":exit_i-ei}
    return row,(exit_i+1 if rem==0 else n)

def simulate(x,symbol,tf,method,ema_filter=False,adx_filter=False):
    rows=[]; i=1
    while i<len(x)-1:
        l=bool(x.long_signal.iloc[i]); s=bool(x.short_signal.iloc[i])
        if l==s: i+=1; continue
        side=1 if l else -1
        if ema_filter:
            ema=float(x.ema200.iloc[i]); close=float(x.close.iloc[i])
            if not np.isfinite(ema) or (side==1 and close<=ema) or (side==-1 and close>=ema):
                i+=1; continue
        if adx_filter:
            adx=float(x.adx.iloc[i])
            if not np.isfinite(adx) or adx<=25:
                i+=1; continue
        row,next_i=one_trade(x,symbol,tf,method,i,side)
        if row: rows.append(row)
        i=max(i+1,next_i)
    return rows

def stats(rows):
    if not rows: return {"trades":0,"closed":0,"unresolved":0,"wins":0,"losses":0,"breakeven":0,"win_rate_pct":None,"avg_return_pct":None,"sum_return_pct":0.0}
    d=pd.DataFrame(rows); closed=d[d.outcome!="UNRESOLVED"]
    wins=int((closed.outcome=="WIN").sum()); losses=int((closed.outcome=="LOSS").sum()); be=int((closed.outcome=="BREAKEVEN").sum())
    return {"trades":len(d),"closed":len(closed),"unresolved":int((d.outcome=="UNRESOLVED").sum()),
       "wins":wins,"losses":losses,"breakeven":be,
       "win_rate_pct":round(wins/len(closed)*100,2) if len(closed) else None,
       "avg_return_pct":round(float(d.net_return_pct.mean()),4),
       "sum_return_pct":round(float(d.net_return_pct.sum()),4),
       "avg_r":round(float(d.r_multiple.mean()),4),
       "tp1_hit_count":int(d.tp1_hit.sum())}

def main():
    out=Path("kst_ema200_adx_filter_results"); (out/"data").mkdir(parents=True,exist_ok=True)
    end=int(time.time()); start=end-DAYS*86400
    selected=bt.universe(TOP); universe=[]; rows_by={}
    variants=("BASELINE","EMA200_FILTER","EMA200_ADX25")
    method="ATR_1.5R"
    for ticker in selected:
        symbol=str(ticker["symbol"]).upper(); label="BTC" if symbol=="PF_XBTUSD" else symbol
        print(f"FETCH {symbol}",flush=True)
        raw=bt.download_1m(symbol,start,end)
        raw.to_csv(out/"data"/f"{label}_1m.csv",index=False)
        coverage=((raw.timestamp.iloc[-1]-raw.timestamp.iloc[0]).total_seconds()/86400 if len(raw)>1 else 0)
        if len(raw)<DAYS*1440*.85:
            print(f"SKIP {symbol}: {coverage:.1f} days",flush=True); continue
        universe.append({"symbol":symbol,"pair":ticker.get("pair"),"coverage_days":round(coverage,2),"one_minute_candles":len(raw)})
        for tf in TIMEFRAMES:
            frame=indicators(bt.resample(raw,tf))
            for variant in variants:
                rows_by.setdefault((tf,variant),[]).extend(simulate(frame,symbol,tf,method,ema_filter=(variant in ("EMA200_FILTER","EMA200_ADX25")),adx_filter=(variant=="EMA200_ADX25")) )
        print(f"DONE {symbol}",flush=True); time.sleep(.08)
    if not any(z["symbol"]=="PF_XBTUSD" for z in universe): raise RuntimeError("BTC data missing")
    if len(universe)<6: raise RuntimeError(f"Only {len(universe)} symbols available")
    results={}
    for tf in TIMEFRAMES:
        results[f"{tf}m"]={}
        for variant in variants:
            rows=rows_by[(tf,variant)]
            pd.DataFrame(rows).to_csv(out/f"trades_{tf}m_{variant}.csv",index=False)
            results[f"{tf}m"][variant]=stats(rows)
            print(f"FINAL {tf}m {variant} "+json.dumps(stats(rows)),flush=True)
    settings={"history_days":DAYS,"symbols_count":len(universe),"universe":"BTC + top 15 Kraken USD-quoted crypto perpetuals by 24h quote volume",
      "timeframes_minutes":list(TIMEFRAMES),"ADX":{"length":14,"threshold":25,"method":"Wilder smoothing"},"entry_filter_test":"Baseline KST vs EMA200 vs EMA200+ADX>25; EMA200 direction filter plus Wilder ADX(14)>25 for third variant","exit_method":"ATR_1.5R fixed for both variants to isolate entry-filter effect","entry":"KST cross on completed candle; next candle open",
      "KST":{"roc_periods":list(ROC_PERIODS),"roc_smoothing":list(ROC_SMOOTH),"weights":list(ROC_WEIGHTS),"signal_sma":SIGNAL_LENGTH},
      "ATR":{"length":ATR_LENGTH,"stop_multiple":ATR_MULT,"R_targets":[1,2]},
      "structure":{"pivot_left":SWING_LEFT,"pivot_right":SWING_RIGHT,"stop":"last confirmed swing; fallback 1.5 ATR","R_targets":[1,2]},
      "partial_exit":"50% at TP1 (1R); remaining 50% at TP2 (2R) for ATR/structure",
      "KST_EXIT":"50% at TP1 (1R), runner exits on opposite KST cross or breakeven stop",
      "breakeven":"after TP1, stop moves to entry effective from next candle",
      "intrabar":"stop-first; TP2 not credited on same candle as TP1",
      "unresolved":"open positions marked to last close for return stats; excluded from win-rate denominator",
      "costs":"fees, spread, slippage, funding and liquidation not modeled",
      "bias":"current 24h volume ranking has survivorship/selection bias"}
    (out/"summary.json").write_text(json.dumps({"settings":settings,"universe":universe,"results":results},indent=2))
    print("ALL_RESULTS_READY",flush=True)
if __name__=="__main__": main()
