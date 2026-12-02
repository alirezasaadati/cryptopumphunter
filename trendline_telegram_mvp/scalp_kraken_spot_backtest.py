#!/usr/bin/env python3
import csv, json, time
from datetime import datetime, timezone
import requests
import numpy as np
import pandas as pd
from scipy.signal import find_peaks

MIN_MARKET_CAP=5_000_000
MAX_MARKET_CAP=1_000_000_000_000
LOOKBACK=60; EMA_TREND_PERIOD=50; RSI_PERIOD=14
RSI_LONG_MIN=55; RSI_SHORT_MAX=45; PULLBACK_WINDOW=2
BREAKOUT_BUFFER=0.001; MIN_VOLUME_MULT=1.8; RISK_REWARD=1.3
SESSIONS=[(7,9),(12,16),(13,15)]
MAP={"BTC":"XBTUSD","ETH":"ETHUSD","SOL":"SOLUSD","XRP":"XRPUSD","ADA":"ADAUSD","DOGE":"DOGEUSD","DOT":"DOTUSD","LINK":"LINKUSD","LTC":"LTCUSD","BCH":"BCHUSD"}
S=requests.Session(); S.headers.update({"User-Agent":"scalp-strategy-backtest/1.1"})

def market_symbols():
    data=S.get("https://api.coinpaprika.com/v1/tickers",timeout=30).json()
    # CoinPaprika can list multiple assets with the same ticker. Keep one best-cap match per mapped symbol.
    best={}
    for x in data:
        sym=x.get("symbol","").upper()
        if sym not in MAP: continue
        cap=x.get("quotes",{}).get("USD",{}).get("market_cap",0) or 0
        if MIN_MARKET_CAP <= cap <= MAX_MARKET_CAP and (sym not in best or cap>best[sym][2]):
            best[sym]=(sym,MAP[sym],cap)
    return [best[k] for k in MAP if k in best]

def candles(pair):
    data=S.get("https://api.kraken.com/0/public/OHLC",params={"pair":pair,"interval":5},timeout=30).json()
    if data.get("error"): raise RuntimeError(str(data["error"]))
    key=next(k for k in data["result"] if k!="last")
    df=pd.DataFrame(data["result"][key],columns=["time","open","high","low","close","vwap","volume","count"])
    for c in ["open","high","low","close","volume"]: df[c]=df[c].astype(float)
    df["time"]=df["time"].astype(int)
    return df.iloc[:-1].reset_index(drop=True)

def active(ts):
    hour=datetime.fromtimestamp(int(ts),tz=timezone.utc).hour
    return any(a<=hour<b for a,b in SESSIONS)

def analyze(df,i):
    diag={"volume_fail":0,"volume_pass":0,"long_peak_fail":0,"long_structure_fail":0,"long_breakout_fail":0,"long_trend_rsi_fail":0,"long_pullback_fail":0,"short_peak_fail":0,"short_structure_fail":0,"short_breakout_fail":0,"short_trend_rsi_fail":0,"short_pullback_fail":0}
    if i+1<max(LOOKBACK,EMA_TREND_PERIOD+5): return None,diag
    r=df.iloc[max(0,i+1-LOOKBACK):i+1].reset_index(drop=True)
    c=r.close.to_numpy(); h=r.high.to_numpy(); l=r.low.to_numpy(); v=r.volume.to_numpy()
    vma=float(np.mean(v[-20:]))
    if vma<=0 or v[-1]<vma*MIN_VOLUME_MULT:
        diag["volume_fail"]=1
        return None,diag
    diag["volume_pass"]=1
    ema=float(df.close.iloc[:i+1].ewm(span=EMA_TREND_PERIOD,adjust=False).mean().iloc[-1])
    delta=pd.Series(c).diff()
    gain=delta.where(delta>0,0).rolling(RSI_PERIOD).mean()
    loss=(-delta.where(delta<0,0)).rolling(RSI_PERIOD).mean()
    rs=gain/loss.replace(0,np.nan)
    raw=(100-(100/(1+rs))).iloc[-1]
    rsi=float(raw) if pd.notna(raw) else 50.0
    hp,_=find_peaks(h,distance=3); lp,_=find_peaks(-l,distance=3)
    ci=len(r)-1; last=float(c[-1]); prev=float(c[-2])
    # Long diagnostics: count the first decisive failed stage.
    if len(hp)<2: diag["long_peak_fail"]=1
    else:
        a,b=hp[-2],hp[-1]; p1,p2=h[a],h[b]
        if p2>=p1: diag["long_structure_fail"]=1
        else:
            slope=(p2-p1)/(b-a); line=slope*ci+(p1-slope*a)
            if not (prev<=line and last>line*(1+BREAKOUT_BUFFER)): diag["long_breakout_fail"]=1
            elif not (last>ema and rsi>RSI_LONG_MIN): diag["long_trend_rsi_fail"]=1
            else:
                found=False
                for j in range(max(0,ci-PULLBACK_WINDOW),ci):
                    if l[j]<=line*1.001 and c[j]>line:
                        sl=float(l[j]*0.997); entry=last; found=True
                        sig={"side":"LONG","entry":entry,"sl":sl,"tp":entry+(entry-sl)*RISK_REWARD,"rsi":rsi,"vol_ratio":float(v[-1]/vma)}
                        return sig,diag
                if not found: diag["long_pullback_fail"]=1
    # Short diagnostics.
    if len(lp)<2: diag["short_peak_fail"]=1
    else:
        a,b=lp[-2],lp[-1]; p1,p2=l[a],l[b]
        if p2<=p1: diag["short_structure_fail"]=1
        else:
            slope=(p2-p1)/(b-a); line=slope*ci+(p1-slope*a)
            if not (prev>=line and last<line*(1-BREAKOUT_BUFFER)): diag["short_breakout_fail"]=1
            elif not (last<ema and rsi<RSI_SHORT_MAX): diag["short_trend_rsi_fail"]=1
            else:
                for j in range(max(0,ci-PULLBACK_WINDOW),ci):
                    if h[j]>=line*0.999 and c[j]<line:
                        sl=float(h[j]*1.003); entry=last
                        sig={"side":"SHORT","entry":entry,"sl":sl,"tp":entry-(sl-entry)*RISK_REWARD,"rsi":rsi,"vol_ratio":float(v[-1]/vma)}
                        return sig,diag
                diag["short_pullback_fail"]=1
    return None,diag

def main():
    syms=market_symbols()
    # Make explicit why BTC may not appear: original configured cap ceiling is $1T.
    btc_excluded={"symbol":"BTC","reason":"current market cap exceeds configured MAX_MARKET_CAP ($1T)"} if "BTC" not in [x[0] for x in syms] else None
    print("Unique eligible symbols:",[(x[0],round(x[2])) for x in syms],flush=True)
    all_trades=[]; errors=[]; totals={"candles_seen":0,"session_eligible":0,"session_skipped":0,"volume_fail":0,"volume_pass":0,"long_peak_fail":0,"long_structure_fail":0,"long_breakout_fail":0,"long_trend_rsi_fail":0,"long_pullback_fail":0,"short_peak_fail":0,"short_structure_fail":0,"short_breakout_fail":0,"short_trend_rsi_fail":0,"short_pullback_fail":0}
    per_symbol=[]
    for sym,pair,cap in syms:
        try:
            df=candles(pair); n=len(df); start=max(LOOKBACK,EMA_TREND_PERIOD+5)-1
            trades=[]; local={k:0 for k in totals}
            for i in range(start,n):
                local["candles_seen"]+=1; totals["candles_seen"]+=1
                if not active(df.time.iloc[i]):
                    local["session_skipped"]+=1; totals["session_skipped"]+=1; continue
                local["session_eligible"]+=1; totals["session_eligible"]+=1
                sig,diag=analyze(df,i)
                for k,v in diag.items(): local[k]+=v; totals[k]+=v
                if not sig: continue
                result="OPEN"; exit_time=0; exit_price=None
                for j in range(i+1,n):
                    bar=df.iloc[j]
                    if int(bar.time)-int(df.time.iloc[i])>48*3600: break
                    if sig["side"]=="LONG": hit_sl=float(bar.low)<=sig["sl"]; hit_tp=float(bar.high)>=sig["tp"]
                    else: hit_sl=float(bar.high)>=sig["sl"]; hit_tp=float(bar.low)<=sig["tp"]
                    if hit_sl: result="SL"; exit_price=sig["sl"]; exit_time=int(bar.time); break
                    if hit_tp: result="TP"; exit_price=sig["tp"]; exit_time=int(bar.time); break
                net=None
                if exit_price is not None:
                    gross=(exit_price/sig["entry"]-1) if sig["side"]=="LONG" else (sig["entry"]/exit_price-1)
                    net=(gross-0.0008)*100
                trades.append({"symbol":sym,"pair":pair,"signal_utc":datetime.fromtimestamp(int(df.time.iloc[i]),tz=timezone.utc).isoformat(),"side":sig["side"],"entry":sig["entry"],"sl":sig["sl"],"tp":sig["tp"],"rsi":sig["rsi"],"vol_ratio":sig["vol_ratio"],"outcome":result,"exit_time_utc":datetime.fromtimestamp(exit_time,tz=timezone.utc).isoformat() if exit_time else "","net_return_pct":round(net,5) if net is not None else ""})
            all_trades.extend(trades)
            per_symbol.append({"symbol":sym,"pair":pair,"market_cap_usd":cap,"closed_5m_candles":n,"signals":len(trades),"diagnostics":local})
            print(f"{sym}: {n} candles; eligible={local['session_eligible']}; volume_pass={local['volume_pass']}; signals={len(trades)}",flush=True)
        except Exception as e:
            errors.append({"symbol":sym,"pair":pair,"error":str(e)})
            print(f"{sym} ERROR: {e}",flush=True)
        time.sleep(1.1)
    closed=[x for x in all_trades if x["outcome"] in ("TP","SL")]
    wins=sum(x["outcome"]=="TP" for x in closed)
    summary={"exchange":"Kraken Spot","timeframe":"5m","available_window_hours":round((720-1)*5/60,2),"signals":len(all_trades),"long":sum(x["side"]=="LONG" for x in all_trades),"short":sum(x["side"]=="SHORT" for x in all_trades),"tp":wins,"sl":len(closed)-wins,"open_unresolved":len(all_trades)-len(closed),"win_rate_closed_pct":round(100*wins/len(closed),2) if closed else None,"avg_net_return_closed_pct":round(float(np.mean([x["net_return_pct"] for x in closed])),5) if closed else None,"symbols_scanned":len(syms),"btc_exclusion":btc_excluded,"diagnostics":totals,"per_symbol":per_symbol,"errors":errors,"caveats":["Current CoinPaprika market caps are used as a proxy; historical caps are not reconstructed.","The configured $1T market-cap ceiling excludes BTC if its current cap is above that threshold.","If SL and TP are both touched in the same 5m candle, SL is counted first.","0.04% fee per side is deducted from closed trade returns; slippage is not modeled.","Only Kraken's latest available 5m OHLC window is tested."]}
    fields=["symbol","pair","signal_utc","side","entry","sl","tp","rsi","vol_ratio","outcome","exit_time_utc","net_return_pct"]
    with open("scalp_kraken_5m_trades.csv","w",newline="") as f:
        w=csv.DictWriter(f,fieldnames=fields);w.writeheader();w.writerows(all_trades)
    with open("scalp_kraken_5m_summary.json","w") as f: json.dump(summary,f,indent=2)
    print("SUMMARY_JSON="+json.dumps(summary),flush=True)
if __name__=="__main__": main()
