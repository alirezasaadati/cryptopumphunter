#!/usr/bin/env python3
import csv, json, time
from datetime import datetime, timezone
import requests
import numpy as np
import pandas as pd
from scipy.signal import find_peaks

TIMEFRAME=5
MIN_MARKET_CAP=5_000_000
MAX_MARKET_CAP=1_000_000_000_000
LOOKBACK=60
EMA_TREND_PERIOD=50
RSI_PERIOD=14
RSI_LONG_MIN=55
RSI_SHORT_MAX=45
PULLBACK_WINDOW=2
BREAKOUT_BUFFER=0.001
MIN_VOLUME_MULT=1.8
RISK_REWARD=1.3
SESSIONS=[(7,9),(12,16),(13,15)]
MAP={"BTC":"XBTUSD","ETH":"ETHUSD","SOL":"SOLUSD","XRP":"XRPUSD","ADA":"ADAUSD","DOGE":"DOGEUSD","DOT":"DOTUSD","LINK":"LINKUSD","LTC":"LTCUSD","BCH":"BCHUSD"}
S=requests.Session()
S.headers.update({"User-Agent":"scalp-strategy-backtest/1.0"})

def market_symbols():
    d=S.get("https://api.coinpaprika.com/v1/tickers",timeout=30).json()
    out=[]
    for x in d:
        q=x.get("quotes",{}).get("USD",{})
        cap=q.get("market_cap",0) or 0
        sym=x.get("symbol","").upper()
        if MIN_MARKET_CAP <= cap <= MAX_MARKET_CAP and sym in MAP:
            out.append((sym,MAP[sym],cap))
    return out

def candles(pair):
    d=S.get("https://api.kraken.com/0/public/OHLC",params={"pair":pair,"interval":5},timeout=30).json()
    if d.get("error"): raise RuntimeError(str(d["error"]))
    k=next(k for k in d["result"] if k!="last")
    df=pd.DataFrame(d["result"][k],columns=["time","open","high","low","close","vwap","volume","count"])
    for c in ["open","high","low","close","volume"]: df[c]=df[c].astype(float)
    df["time"]=df["time"].astype(int)
    # Kraken's final row is the still-forming candle; exclude it.
    return df.iloc[:-1].reset_index(drop=True)

def active(ts):
    h=datetime.fromtimestamp(int(ts),tz=timezone.utc).hour
    return any(a <= h < b for a,b in SESSIONS)

def detect(df, i):
    if i+1 < max(LOOKBACK,EMA_TREND_PERIOD+5): return None
    recent=df.iloc[max(0,i+1-LOOKBACK):i+1].reset_index(drop=True)
    closes=recent.close.to_numpy(); highs=recent.high.to_numpy(); lows=recent.low.to_numpy(); vols=recent.volume.to_numpy()
    vol_ma=float(np.mean(vols[-20:]))
    if vol_ma<=0 or vols[-1] < vol_ma*MIN_VOLUME_MULT: return None
    ema=float(df.close.iloc[:i+1].ewm(span=EMA_TREND_PERIOD,adjust=False).mean().iloc[-1])
    delta=pd.Series(closes).diff()
    gain=delta.where(delta>0,0).rolling(RSI_PERIOD).mean()
    loss=(-delta.where(delta<0,0)).rolling(RSI_PERIOD).mean()
    rs=gain/loss.replace(0,np.nan)
    rsi=(100-(100/(1+rs))).iloc[-1]
    current_rsi=float(rsi) if pd.notna(rsi) else 50.0
    hp,_=find_peaks(highs,distance=3); lp,_=find_peaks(-lows,distance=3)
    ci=len(recent)-1; last=float(closes[-1]); prev=float(closes[-2])
    if len(hp)>=2:
        a,b=hp[-2],hp[-1]; p1,p2=highs[a],highs[b]
        if p2<p1:
            slope=(p2-p1)/(b-a); line=slope*ci+(p1-slope*a)
            if prev<=line and last>line*(1+BREAKOUT_BUFFER) and last>ema and current_rsi>RSI_LONG_MIN:
                for j in range(max(0,ci-PULLBACK_WINDOW),ci):
                    if lows[j]<=line*1.001 and closes[j]>line:
                        sl=float(lows[j]*0.997); entry=last
                        return {"side":"LONG","entry":entry,"sl":sl,"tp":entry+(entry-sl)*RISK_REWARD,"rsi":current_rsi,"vol_ratio":float(vols[-1]/vol_ma)}
    if len(lp)>=2:
        a,b=lp[-2],lp[-1]; p1,p2=lows[a],lows[b]
        if p2>p1:
            slope=(p2-p1)/(b-a); line=slope*ci+(p1-slope*a)
            if prev>=line and last<line*(1-BREAKOUT_BUFFER) and last<ema and current_rsi<RSI_SHORT_MAX:
                for j in range(max(0,ci-PULLBACK_WINDOW),ci):
                    if highs[j]>=line*0.999 and closes[j]<line:
                        sl=float(highs[j]*1.003); entry=last
                        return {"side":"SHORT","entry":entry,"sl":sl,"tp":entry-(sl-entry)*RISK_REWARD,"rsi":current_rsi,"vol_ratio":float(vols[-1]/vol_ma)}
    return None

def main():
    syms=market_symbols()
    print("Eligible mapped symbols by current CoinPaprika market cap:",[(x[0],round(x[2])) for x in syms],flush=True)
    all_trades=[]; errors=[]
    for sym,pair,cap in syms:
        try:
            df=candles(pair)
            n=len(df); trades=[]
            for i in range(max(LOOKBACK,EMA_TREND_PERIOD+5)-1,n):
                if not active(df.time.iloc[i]): continue
                sig=detect(df,i)
                if not sig: continue
                result="OPEN"; exit_time=""; exit_price=None
                for j in range(i+1,n):
                    f=df.iloc[j]
                    if int(f.time)-int(df.time.iloc[i])>48*3600: break
                    if sig["side"]=="LONG":
                        sl=float(f.low)<=sig["sl"]; tp=float(f.high)>=sig["tp"]
                    else:
                        sl=float(f.high)>=sig["sl"]; tp=float(f.low)<=sig["tp"]
                    if sl:
                        result="SL"; exit_price=sig["sl"]; exit_time=int(f.time); break
                    if tp:
                        result="TP"; exit_price=sig["tp"]; exit_time=int(f.time); break
                ret=None
                if exit_price is not None:
                    gross=(exit_price/sig["entry"]-1) if sig["side"]=="LONG" else (sig["entry"]/exit_price-1)
                    ret=(gross-0.0008)*100
                trades.append({"symbol":sym,"pair":pair,"signal_utc":datetime.fromtimestamp(int(df.time.iloc[i]),tz=timezone.utc).isoformat(),"side":sig["side"],"entry":sig["entry"],"sl":sig["sl"],"tp":sig["tp"],"rsi":sig["rsi"],"vol_ratio":sig["vol_ratio"],"outcome":result,"exit_time_utc":datetime.fromtimestamp(exit_time,tz=timezone.utc).isoformat() if exit_time else "","net_return_pct":round(ret,5) if ret is not None else ""})
            all_trades.extend(trades)
            print(f"{sym}: {n} closed candles, {len(trades)} signals",flush=True)
        except Exception as e:
            errors.append({"symbol":sym,"pair":pair,"error":str(e)})
            print(f"{sym} ERROR: {e}",flush=True)
        time.sleep(1.1)
    closed=[x for x in all_trades if x["outcome"] in ("TP","SL")]
    wins=sum(x["outcome"]=="TP" for x in closed)
    summary={"exchange":"Kraken Spot","timeframe":"5m","available_window_hours":round((720-1)*5/60,2),"signals":len(all_trades),"long":sum(x["side"]=="LONG" for x in all_trades),"short":sum(x["side"]=="SHORT" for x in all_trades),"tp":wins,"sl":len(closed)-wins,"open_unresolved":len(all_trades)-len(closed),"win_rate_closed_pct":round(100*wins/len(closed),2) if closed else None,"avg_net_return_closed_pct":round(float(np.mean([x["net_return_pct"] for x in closed])),5) if closed else None,"symbols_scanned":len(syms),"errors":errors,"caveats":["Only the latest 719 completed 5m candles are available from Kraken OHLC API (~60 hours).","Current CoinPaprika market caps are used as the code's market-cap filter; historical market caps are not reconstructed.","Signals are evaluated on each candle close and the next candles; if SL and TP are both touched in one candle, SL is counted first.","No slippage or funding; 0.04% fee per side assumed for reporting although the original code did not model fees."]}
    with open("scalp_kraken_5m_trades.csv","w",newline="") as f:
        w=csv.DictWriter(f,fieldnames=list(all_trades[0]) if all_trades else ["symbol","pair","signal_utc","side","entry","sl","tp","rsi","vol_ratio","outcome","exit_time_utc","net_return_pct"]);w.writeheader();w.writerows(all_trades)
    with open("scalp_kraken_5m_summary.json","w") as f: json.dump(summary,f,indent=2)
    print("SUMMARY_JSON="+json.dumps(summary),flush=True)
if __name__=="__main__": main()
