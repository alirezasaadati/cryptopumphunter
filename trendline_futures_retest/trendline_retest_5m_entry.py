#!/usr/bin/env python3
"""15m trendline breakout with 5m retest/entry; 1h trend filter. Signal-only."""
from __future__ import annotations
import argparse, json
from pathlib import Path
import numpy as np
import pandas as pd

LEVERAGE=10
MARGIN_TARGET=0.30
FEE_PER_SIDE=0.0004
SLIPPAGE_PER_SIDE=0.0002
PIVOT_LEFT=2
PIVOT_RIGHT=2
MAX_RETEST_5M_BARS=36
BREAK_ATR_BUFFER=0.10
RETEST_ATR_TOLERANCE=0.25
STOP_ATR_BUFFER=0.20
MIN_BREAK_BODY_ATR=0.50
MIN_BREAK_VOLUME_RATIO=1.20
MAX_STOP_DISTANCE_PCT=0.025
MIN_STOP_DISTANCE_PCT=0.0025

def load_csv(path):
    df=pd.read_csv(path)
    required=["timestamp","open","high","low","close","volume"]
    if any(c not in df for c in required): raise ValueError(f"{path}: missing required columns")
    df["timestamp"]=pd.to_datetime(df.timestamp,utc=True)
    return df.set_index("timestamp").sort_index()[required[1:]].astype(float).loc[lambda x:~x.index.duplicated(keep="last")]

def add_atr(df,period=14):
    x=df.copy(); prev=x.close.shift(1)
    tr=pd.concat([x.high-x.low,(x.high-prev).abs(),(x.low-prev).abs()],axis=1).max(axis=1)
    x["atr"]=tr.ewm(alpha=1/period,adjust=False,min_periods=period).mean()
    return x

def hourly_trend(df):
    c=df.close; e20=c.ewm(span=20,adjust=False,min_periods=20).mean()
    e50=c.ewm(span=50,adjust=False,min_periods=50).mean()
    rising=e50>e50.shift(3); falling=e50<e50.shift(3)
    s=pd.Series("NEUTRAL",index=df.index,dtype="object")
    s.loc[(c>e20)&(e20>e50)&rising]="LONG"
    s.loc[(c<e20)&(e20<e50)&falling]="SHORT"
    s.index=s.index+pd.Timedelta(hours=1)
    return s

def pivots(values,end,kind):
    found=[]
    for p in range(max(PIVOT_LEFT,end-120),end-PIVOT_RIGHT+1):
        w=values[p-PIVOT_LEFT:p+PIVOT_RIGHT+1]; v=values[p]
        if kind=="high" and v==np.max(w) and np.count_nonzero(w==v)==1: found.append(p)
        if kind=="low" and v==np.min(w) and np.count_nonzero(w==v)==1: found.append(p)
    return found

def line_at_time(a,ya,b,yb,ta,tb):
    return ya+(yb-ya)*(tb-ta).total_seconds()/(ta-tb if False else (tb-ta).total_seconds()) if False else ya+(yb-ya)*(tb-ta).total_seconds()/(900*(b-a))

def target_price(side,entry):
    move=MARGIN_TARGET/LEVERAGE+2*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE)
    return entry*(1+move) if side=="LONG" else entry*(1-move)

def net_return(side,entry,exitp):
    gross=(exitp-entry)/entry if side=="LONG" else (entry-exitp)/entry
    return (gross-2*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE))*LEVERAGE*100

def signals_for(symbol,m5,m15,h1,btc1h):
    x15=add_atr(m15); x5=add_atr(m5)
    trend=hourly_trend(h1)
    btc=hourly_trend(btc1h) if btc1h is not None and not btc1h.empty else None
    close15=x15.index+pd.Timedelta(minutes=15)
    close5=x5.index+pd.Timedelta(minutes=5)
    out=[]; i=max(60,PIVOT_LEFT+PIVOT_RIGHT+5)
    while i<len(x15)-1:
        t15=close15[i]
        side=trend.asof(t15) if len(trend) else "NEUTRAL"
        if side not in ("LONG","SHORT"): i+=1; continue
        if side=="SHORT":
            if btc is None or btc.asof(t15)!="SHORT": i+=1; continue
        row=x15.iloc[i]; atr=row.atr
        if not np.isfinite(atr) or atr<=0: i+=1; continue
        kind="high" if side=="LONG" else "low"
        ps=pivots((x15.high if side=="LONG" else x15.low).to_numpy(),i,kind)
        if len(ps)<2: i+=1; continue
        a,b=ps[-2:]
        ya=float(x15.high.iloc[a] if side=="LONG" else x15.low.iloc[a])
        yb=float(x15.high.iloc[b] if side=="LONG" else x15.low.iloc[b])
        if (side=="LONG" and yb>=ya) or (side=="SHORT" and yb<=ya): i+=1; continue
        level=ya+(yb-ya)*(i-a)/(b-a)
        prior=ya+(yb-ya)*(i-1-a)/(b-a)
        volavg=x15.volume.iloc[max(0,i-20):i].mean()
        body=abs(row.close-row.open)
        if side=="LONG":
            broke=x15.close.iloc[i-1]<=prior+BREAK_ATR_BUFFER*atr and row.close>level+BREAK_ATR_BUFFER*atr
            candle=row.close>row.open and body>=MIN_BREAK_BODY_ATR*atr
        else:
            broke=x15.close.iloc[i-1]>=prior-BREAK_ATR_BUFFER*atr and row.close<level-BREAK_ATR_BUFFER*atr
            candle=row.close<row.open and body>=MIN_BREAK_BODY_ATR*atr
        volume=np.isfinite(volavg) and volavg>0 and row.volume>=MIN_BREAK_VOLUME_RATIO*volavg
        if not (broke and candle and volume): i+=1; continue

        # 5m retest starts strictly after the completed 15m breakout candle.
        j0=int(close5.searchsorted(t15,side="right"))
        j1=min(len(x5),j0+MAX_RETEST_5M_BARS)
        found=None
        for j in range(j0,j1):
            t5=close5[j]
            st=trend.asof(t5) if len(trend) else "NEUTRAL"
            if st!=side: continue
            if side=="SHORT" and (btc is None or btc.asof(t5)!="SHORT"): continue
            r=x5.iloc[j]; atr5=r.atr
            if not np.isfinite(atr5) or atr5<=0: continue
            # Extrapolate the fixed 15m trendline to the 5m candle close.
            level5=ya+(yb-ya)*((t5-x15.index[a]).total_seconds()/900)/(b-a)
            tol=RETEST_ATR_TOLERANCE*atr5
            if side=="LONG":
                touched=r.low<=level5+tol
                held=r.close>level5 and r.close>r.open
                if touched and held:
                    zone=min(float(x15.low.iloc[i]),float(x5.low.iloc[j0:j+1].min()))
                    stop=zone-STOP_ATR_BUFFER*atr5
                    risk=(float(r.close)-stop)/float(r.close)
            else:
                touched=r.high>=level5-tol
                held=r.close<level5 and r.close<r.open
                if touched and held:
                    zone=max(float(x15.high.iloc[i]),float(x5.high.iloc[j0:j+1].max()))
                    stop=zone+STOP_ATR_BUFFER*atr5
                    risk=(stop-float(r.close))/float(r.close)
            if touched and held and MIN_STOP_DISTANCE_PCT<=risk<=MAX_STOP_DISTANCE_PCT:
                found={"symbol":symbol,"side":side,"signal_time":t5.isoformat(),"entry":float(r.close),
                    "stop":float(stop),"target":target_price(side,float(r.close)),"risk_pct":risk*100,
                    "trendline":float(level5),"break_time":t15.isoformat(),"entry_timeframe":"5m",
                    "structure_timeframe":"15m"}
                break
        if found:
            out.append(found)
            # Avoid multiple entries from the same local structure immediately after a retest.
            i=max(i+1,int((pd.Timestamp(found["signal_time"])-x15.index[0]).total_seconds()//900)+1)
        else: i+=1
    return out

def backtest(symbol,m5,m15,h1,btc):
    sigs=signals_for(symbol,m5,m15,h1,btc); x5=add_atr(m5); close5=x5.index+pd.Timedelta(minutes=5)
    results=[]; last_exit=None
    for s in sigs:
        t=pd.Timestamp(s["signal_time"])
        if last_exit is not None and t<last_exit: continue
        i=close5.get_indexer([t])[0]
        outcome,xt,xp="OPEN",None,None
        for j in range(i+1,len(x5)):
            bar=x5.iloc[j]
            sl=bar.low<=s["stop"] if s["side"]=="LONG" else bar.high>=s["stop"]
            tp=bar.high>=s["target"] if s["side"]=="LONG" else bar.low<=s["target"]
            if sl: outcome,xt,xp="SL",close5[j],s["stop"]; break
            if tp: outcome,xt,xp="TP",close5[j],s["target"]; break
        pnl=net_return(s["side"],s["entry"],xp) if xp is not None else None
        if xt is not None: last_exit=xt
        results.append({**s,"outcome":outcome,"exit_time":xt.isoformat() if xt is not None else "",
                        "exit_price":xp,"net_margin_return_pct":round(pnl,4) if pnl is not None else None})
    return results

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--data-dir",default="data"); ap.add_argument("--output",default="trades_5m_entry.csv")
    ap.add_argument("--symbols",default="")
    args=ap.parse_args(); root=Path(args.data_dir)
    symbols=[s.strip() for s in args.symbols.split(",") if s.strip()]
    if not symbols: symbols=sorted(p.name[:-7] for p in root.glob("*_15m.csv") if p.name!="BTC_15m.csv")
    btcpath=root/"BTC_1h.csv"; btc=load_csv(btcpath) if btcpath.exists() else None
    results=[]
    for sym in symbols:
        paths=[root/f"{sym}_{tf}.csv" for tf in ("5m","15m","1h")]
        if not all(p.exists() for p in paths):
            print(f"SKIP {sym}: missing one of 5m/15m/1h"); continue
        results.extend(backtest(sym,load_csv(paths[0]),load_csv(paths[1]),load_csv(paths[2]),btc))
    out=pd.DataFrame(results); out.to_csv(args.output,index=False)
    closed=out[out.outcome.isin(["TP","SL"])] if not out.empty else out
    wins=int((closed.outcome=="TP").sum()) if not closed.empty else 0
    losses=int((closed.outcome=="SL").sum()) if not closed.empty else 0
    sides={}
    for side in ("LONG","SHORT"):
        z=closed[closed.side==side] if not closed.empty else closed
        sides[side]={"trades":len(z),"tp":int((z.outcome=="TP").sum()) if len(z) else 0,
            "sl":int((z.outcome=="SL").sum()) if len(z) else 0,
            "win_rate_pct":round((z.outcome=="TP").mean()*100,2) if len(z) else None,
            "sum_net_margin_return_pct":round(float(z.net_margin_return_pct.sum()),4) if len(z) else 0}
    print(json.dumps({"symbols":symbols,"signals":len(out),"closed":len(closed),"tp":wins,"sl":losses,
        "win_rate_pct":round(wins/len(closed)*100,2) if len(closed) else None,
        "avg_net_margin_return_pct":round(float(closed.net_margin_return_pct.mean()),4) if len(closed) else None,
        "sum_net_margin_return_pct":round(float(closed.net_margin_return_pct.sum()),4) if len(closed) else None,
        "by_side":sides,"model":{"structure":"15m","entry":"5m","trend_filter":"1h","leverage":LEVERAGE,
        "target_net_margin_pct":30,"fees_per_side_pct":FEE_PER_SIDE*100,"slippage_per_side_pct":SLIPPAGE_PER_SIDE*100,
        "max_retest_wait_minutes":MAX_RETEST_5M_BARS*5,"same_candle_sl_first":True}},indent=2))

if __name__=="__main__": main()
