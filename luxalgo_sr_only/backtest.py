#!/usr/bin/env python3
"""Standalone LuxAlgo S&R MTF concept test; no other signal indicators or filters."""
import argparse, json, time
from pathlib import Path
import numpy as np
import pandas as pd
import requests

BASE="https://futures.kraken.com"
TIMEFRAMES=[5,15,30,45]
ALLOWED_EVENTS={5:["BREAKOUT"],15:["RETEST","REJECTION"],30:["RETEST","REJECTION"],45:["BREAKOUT"]}
# Higher-timeframe S&R levels are confirmed before being exposed to chart bars.
DETECTION_TF_MAP={1:5,3:15,5:15,15:60,30:120,45:180,60:240}
TARGETS=[0.005,0.01,0.015,0.02,0.03]
DETECTION_LENGTH=15
MARGIN=2.0
ATR_VOL_LENGTH=17

def get(url,params=None):
    r=requests.get(url,params=params,timeout=40,headers={"Accept":"application/json"})
    r.raise_for_status()
    o=r.json()
    if o.get("result")=="error": raise RuntimeError(o)
    return o

def universe(top):
    tickers=get(BASE+"/derivatives/api/v3/tickers").get("tickers",[])
    excluded={"XAU","XAG","WTI","BRN","BRENT","NG","OIL","GAS"}
    valid=[]
    for t in tickers:
        sym=str(t.get("symbol","")).upper()
        pair=str(t.get("pair",""))
        parts=pair.split(":") if ":" in pair else []
        base=parts[0].strip().upper() if len(parts)==2 else ""
        quote=parts[1].strip().upper() if len(parts)==2 else ""
        # Kraken tokenized equities use an x-suffixed underlying (e.g. NVDAx/MSTRx).
        # Keep USD-quoted crypto perpetuals only; exclude commodities, fiat and indices.
        non_crypto={"XAU","XAG","WTI","BRN","BRENT","NG","OIL","GAS","EUR","GBP","JPY","CHF","AUD","CAD","DXY"}
        if (t.get("tag")=="perpetual" and sym.startswith("PF_") and base and quote=="USD"
            and not base.endswith("X") and base not in non_crypto
            and not t.get("suspended",False) and t.get("volumeQuote") is not None):
            valid.append(t)
    valid.sort(key=lambda x:float(x.get("volumeQuote",0) or 0),reverse=True)
    btc=next((x for x in valid if x["symbol"].upper()=="PF_XBTUSD"),None)
    if btc is None: raise RuntimeError("PF_XBTUSD not found")
    return [btc]+[x for x in valid if x["symbol"].upper()!="PF_XBTUSD"][:top]

def download_1m(symbol,start,end):
    cursor=start; rows=[]; seen=set(); step=60
    while cursor<end:
        if cursor in seen: raise RuntimeError(f"pagination stalled: {symbol} {cursor}")
        seen.add(cursor)
        obj=get(f"{BASE}/api/charts/v1/trade/{symbol}/1m",{"from":cursor,"to":end})
        candles=obj.get("candles",[])
        if not candles: break
        page=[]
        for c in candles:
            ms=c.get("time")
            if ms is None: continue
            sec=int(ms)//1000
            if start<=sec<=end:
                page.append({"timestamp":pd.to_datetime(int(ms),unit="ms",utc=True),
                    "open":float(c["open"]),"high":float(c["high"]),"low":float(c["low"]),
                    "close":float(c["close"]),"volume":float(c.get("volume",0) or 0)})
        rows.extend(page)
        last=max((int(x["timestamp"].timestamp()) for x in page),default=None)
        if last is None or last>=end-step: break
        nxt=last+step
        if nxt<=cursor: raise RuntimeError("pagination failed to advance")
        cursor=nxt
        time.sleep(.08)
        if len(candles)<2000 and not obj.get("more_candles",False): break
    if not rows: return pd.DataFrame(columns=["timestamp","open","high","low","close","volume"])
    return pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp").reset_index(drop=True)

def resample(raw,minutes):
    x=raw.copy()
    x["timestamp"]=pd.to_datetime(x.timestamp,utc=True)
    x=x.sort_values("timestamp").set_index("timestamp")
    if minutes==1: return x.reset_index()
    a=x.resample(f"{minutes}min",origin="epoch",closed="left",label="left").agg(
        open=("open","first"),high=("high","max"),low=("low","min"),
        close=("close","last"),volume=("volume","sum"),count=("close","count"))
    # Require complete bars, preventing partial-bar signals.
    a=a[a["count"]==minutes].drop(columns="count").dropna()
    return a.reset_index()

def luxalgo_events(df):
    """Causal OHLCV event engine based on the published LuxAlgo S&R event model.
    Pivots are only activated after the right-side confirmation window has closed.
    """
    x=df.reset_index(drop=True); n=len(x); L=DETECTION_LENGTH
    hi=x.high.astype(float); lo=x.low.astype(float); op=x.open.astype(float)
    cl=x.close.astype(float); vol=x.volume.astype(float)
    span_hi=hi.rolling(L,min_periods=L).max()
    span_lo=lo.rolling(L,min_periods=L).min()
    frac=((span_hi-span_lo)/span_hi.replace(0,np.nan)).fillna(0)
    candidate_hi=hi.shift(L); candidate_lo=lo.shift(L)
    ph=candidate_hi.eq(hi.rolling(2*L+1,min_periods=2*L+1).max())
    pl=candidate_lo.eq(lo.rolling(2*L+1,min_periods=2*L+1).min())
    tr=pd.concat([hi-lo,(hi-cl.shift()).abs(),(lo-cl.shift()).abs()],axis=1).max(axis=1)
    atr=tr.ewm(alpha=1/ATR_VOL_LENGTH,adjust=False,min_periods=ATR_VOL_LENGTH).mean()
    vavg=vol.rolling(ATR_VOL_LENGTH,min_periods=ATR_VOL_LENGTH).mean()
    upper_wick=hi-np.maximum(op,cl); lower_wick=np.minimum(op,cl)-lo
    hv=vol>=1.618*vavg
    ev={k:np.zeros(n,dtype=bool) for k in
        ["BREAKOUT_LONG","BREAKOUT_SHORT","TEST_LONG","TEST_SHORT",
         "RETEST_LONG","RETEST_SHORT","REJECTION_LONG","REJECTION_SHORT"]}
    resistance=None; support=None
    rbroke=sbroke=False; rtested=stested=False; rretested=sretested=False
    for i in range(2*L+1,n):
        f=float(frac.iloc[i])
        if bool(ph.iloc[i]):
            p=float(candidate_hi.iloc[i]); w=p*f*.17*MARGIN
            resistance=(p-w,p); rbroke=rtested=rretested=False
        if bool(pl.iloc[i]):
            p=float(candidate_lo.iloc[i]); w=p*f*.17*MARGIN
            support=(p,p+w); sbroke=stested=sretested=False
        if resistance:
            bot,top=resistance
            if not rbroke and cl.iloc[i]>top*(1+f*.17):
                ev["BREAKOUT_LONG"][i]=True; rbroke=True
                support=(bot,top); sbroke=stested=sretested=False
            elif rbroke and not rretested and i>0 and op.iloc[i-1]<top and hi.iloc[i-1]>bot and cl.iloc[i-1]<bot:
                ev["RETEST_LONG"][i]=True; rretested=True
            elif not rbroke and not rtested and i>0 and hi.iloc[i-1]>bot and cl.iloc[i-1]<top and cl.iloc[i]<top:
                ev["TEST_SHORT"][i]=True; rtested=True
        if support:
            bot,top=support
            if not sbroke and cl.iloc[i]<bot*(1-f*.17):
                ev["BREAKOUT_SHORT"][i]=True; sbroke=True
                resistance=(bot,top); rbroke=rtested=rretested=False
            elif sbroke and not sretested and i>0 and op.iloc[i-1]>bot and lo.iloc[i-1]<top and cl.iloc[i-1]>top:
                ev["RETEST_SHORT"][i]=True; sretested=True
            elif not sbroke and not stested and i>0 and lo.iloc[i-1]<top and cl.iloc[i-1]>bot and cl.iloc[i]>bot:
                ev["TEST_LONG"][i]=True; stested=True
        # LuxAlgo describes rejection as high-volume pin bars, not necessarily zone-bound.
        if i>0 and bool(hv.iloc[i-1]) and np.isfinite(atr.iloc[i-1]):
            if lower_wick.iloc[i-1]>=1.618*atr.iloc[i-1] and cl.iloc[i-1]>op.iloc[i-1]:
                ev["REJECTION_LONG"][i]=True
            if upper_wick.iloc[i-1]>=1.618*atr.iloc[i-1] and cl.iloc[i-1]<op.iloc[i-1]:
                ev["REJECTION_SHORT"][i]=True
    return ev

def map_mtf_events(chart, raw, detection_minutes):
    """Map confirmed higher-timeframe events to the first chart bar at/after HTF close."""
    det=resample(raw,detection_minutes)
    if len(det)<2*DETECTION_LENGTH+40:
        return None
    ev=luxalgo_events(det)
    out=chart.copy()
    for name, flags in ev.items():
        mapped=np.zeros(len(out),dtype=bool)
        signal_idx=np.flatnonzero(flags)
        if len(signal_idx):
            # HTF timestamps label bar opens; event is actionable only at bar close.
            available=(pd.to_datetime(det.timestamp.iloc[signal_idx],utc=True)
                       +pd.Timedelta(minutes=detection_minutes)).astype("int64").to_numpy()
            chart_ns=pd.to_datetime(out.timestamp,utc=True).astype("int64").to_numpy()
            positions=np.searchsorted(chart_ns,available,side="left")
            positions=positions[positions<len(out)]
            mapped[positions]=True
        out[name]=mapped
    return out

def simulate(df,symbol,tf,event,target):
    longcol=event+"_LONG"; shortcol=event+"_SHORT"
    n=len(df); rows=[]; i=0
    while i<n-1:
        long_signal=bool(df[longcol].iloc[i]); short_signal=bool(df[shortcol].iloc[i])
        # Ambiguous opposing events on the same bar are not traded.
        side=1 if long_signal and not short_signal else (-1 if short_signal and not long_signal else 0)
        if not side: i+=1; continue
        ei=i+1; entry=float(df.open.iloc[ei])
        if not np.isfinite(entry) or entry<=0: i+=1; continue
        stop=entry*(1-side*target); take=entry*(1+side*target)
        outcome="UNRESOLVED"; xi=n-1
        for j in range(ei,n):
            h=float(df.high.iloc[j]); l=float(df.low.iloc[j])
            sh=(l<=stop) if side==1 else (h>=stop)
            th=(h>=take) if side==1 else (l<=take)
            if sh: outcome="LOSS"; xi=j; break
            if th: outcome="WIN"; xi=j; break
        rows.append({"symbol":symbol,"timeframe":tf,"event":event,
            "side":"LONG" if side==1 else "SHORT","target_stop_pct":target*100,
            "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
            "exit_time":df.timestamp.iloc[xi].isoformat(),"entry":entry,"stop":stop,"target":take,
            "outcome":outcome,"bars_held":xi-ei})
        i=xi+1 if outcome!="UNRESOLVED" else n
    return rows

def stats(rows):
    if not rows: return {"trades":0,"wins":0,"losses":0,"unresolved":0,"win_rate_pct":None}
    d=pd.DataFrame(rows); w=int((d.outcome=="WIN").sum()); l=int((d.outcome=="LOSS").sum())
    u=int((d.outcome=="UNRESOLVED").sum()); resolved=w+l
    return {"trades":len(d),"wins":w,"losses":l,"unresolved":u,"resolved":resolved,
        "win_rate_pct":round(w/resolved*100,2) if resolved else None,
        "long_trades":int((d.side=="LONG").sum()),"short_trades":int((d.side=="SHORT").sum()),
        "avg_bars_to_resolution":round(float(d[d.outcome!="UNRESOLVED"].bars_held.mean()),2) if resolved else None}

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--days",type=int,default=30); p.add_argument("--top",type=int,default=15)
    p.add_argument("--out",default="luxalgo_sr_only_results")
    a=p.parse_args(); out=Path(a.out); data=out/"data"; data.mkdir(parents=True,exist_ok=True)
    end=int(time.time()); start=end-a.days*86400; selected=universe(a.top); meta=[]
    for t in selected:
        sym=t["symbol"].upper(); name="BTC" if sym=="PF_XBTUSD" else sym
        meta.append({"symbol":sym,"file_symbol":name,"pair":t.get("pair"),"volumeQuote24h":t.get("volumeQuote")})
    (data/"universe.json").write_text(json.dumps(meta,indent=2))
    raw_by_symbol={}
    for item in meta:
        path=data/f'{item["file_symbol"]}_1m.csv'
        raw=download_1m(item["symbol"],start,end)
        raw.to_csv(path,index=False); raw_by_symbol[item["file_symbol"]]=raw
        coverage=(raw.timestamp.iloc[-1]-raw.timestamp.iloc[0]).total_seconds()/86400 if len(raw)>1 else 0
        print(f'DOWNLOADED {item["symbol"]}: {len(raw)} 1m candles, {coverage:.1f}d',flush=True)
        if len(raw)<a.days*1440*.85:
            print(f"SKIPPED {item['symbol']}: insufficient history ({coverage:.1f}d)",flush=True)
            raw_by_symbol.pop(item["file_symbol"],None)
            meta=[m for m in meta if m["symbol"]!=item["symbol"]]
            path.unlink(missing_ok=True)
        time.sleep(.1)
    if "BTC" not in raw_by_symbol: raise RuntimeError("BTC history is incomplete; cannot run benchmark")
    if len(raw_by_symbol)<6: raise RuntimeError("Too few symbols with complete history for a meaningful test")
    (data/"universe.json").write_text(json.dumps(meta,indent=2))
    events_list=["BREAKOUT","TEST","RETEST","REJECTION","ALL"]
    summary={}; alltrades=[]
    for mins in TIMEFRAMES:
        tf=f"{mins}m" if mins<60 else "1h"
        detection_minutes=DETECTION_TF_MAP[mins]
        frames={}
        for item in meta:
            raw=raw_by_symbol[item["file_symbol"]]
            frame=resample(raw,mins)
            if len(frame)<100: continue
            frame=map_mtf_events(frame,raw,detection_minutes)
            if frame is None: continue
            frames[item["symbol"]]=frame
        allowed=ALLOWED_EVENTS[mins]
        # Suppress every event type not explicitly permitted for this chart timeframe.
        for frame in frames.values():
            for event_name in ("BREAKOUT","TEST","RETEST","REJECTION"):
                if event_name not in allowed:
                    frame[event_name+"_LONG"]=False
                    frame[event_name+"_SHORT"]=False
        print(f"PREPARED chart={tf} detection={detection_minutes}m allowed={allowed} symbols={len(frames)}",flush=True)
        for event in allowed+["ALL"]:
            for target in TARGETS:
                rows=[]
                for symbol,frame in frames.items():
                    if event=="ALL":
                        frame=frame.copy()
                        frame["ALL_LONG"]=frame.BREAKOUT_LONG|frame.TEST_LONG|frame.RETEST_LONG|frame.REJECTION_LONG
                        frame["ALL_SHORT"]=frame.BREAKOUT_SHORT|frame.TEST_SHORT|frame.RETEST_SHORT|frame.REJECTION_SHORT
                    rows.extend(simulate(frame,symbol,tf,event,target))
                key=f"{tf}_{event}_TP{target*100:.1f}_SL{target*100:.1f}"
                summary[key]=stats(rows); alltrades.extend(rows)
                print(key,json.dumps(summary[key]),flush=True)
        (out/"summary_partial.json").write_text(json.dumps({"settings":{"completed_through":tf,"detection_timeframe_minutes":detection_minutes},"results":summary},indent=2))
        pd.DataFrame(alltrades).to_csv(out/"trades_partial.csv",index=False)
    pd.DataFrame(alltrades).to_csv(out/"trades.csv",index=False)
    config={"engine":"LuxAlgo Support and Resistance Signals MTF concepts only; no SuperTrend, HalfTrend, RSI, MACD, BTC alignment or external trend filter",
        "history_days":a.days,"universe":"BTC plus current top 15 Kraken Futures USD-quoted crypto perpetuals by 24h quote volume; tokenized equities and non-crypto excluded",
        "chart_timeframes_minutes":TIMEFRAMES,"allowed_events_by_chart_timeframe":ALLOWED_EVENTS,"detection_timeframe_by_chart_minutes":{k:DETECTION_TF_MAP[k] for k in TIMEFRAMES},
        "detection_timeframe":"Higher timeframe; event is mapped to first chart bar at/after detection candle close",
        "detection_length":DETECTION_LENGTH,"zone_margin":MARGIN,"events":events_list,
        "trade_evaluation":"next candle open; symmetric fixed TP/SL price move grid 0.5%,1%,1.5%,2%,3%; stop-first if both touched in same candle",
        "overlap":"one active trade per symbol/event/target combination; unresolved trades excluded from resolved win-rate denominator",
        "caveats":["This is a causal OHLCV research implementation of the published LuxAlgo event definitions, not the TradingView Pine runtime. Validate signal timestamps against official indicator alerts/export before treating as exact parity.",
        "Rejection uses high-volume pin-bar logic; event logic may differ from the Pine source implementation.",
        "Current-volume universe has survivorship bias; no fees, slippage, funding, liquidation or spread model.",
        "Higher-timeframe S&R is a causal OHLCV reconstruction, not the official TradingView Pine runtime; exact LuxAlgo parity remains unverified.",
        "Same-bar opposing long/short events are skipped to avoid directional tie bias."]}
    (out/"summary.json").write_text(json.dumps({"settings":config,"results":summary},indent=2))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
