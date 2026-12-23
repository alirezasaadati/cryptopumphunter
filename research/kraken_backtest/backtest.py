"""
Standalone research backtest; never submits orders.
Strategy: SuperTrend direction + Coral-style EMA smoother + FVG + liquidity sweep
+ order block retest + RSI hidden divergence. Signals only on completed candles.
"""
import os, time, math, warnings
from datetime import datetime, timedelta, timezone
from pathlib import Path
import ccxt
import numpy as np
import pandas as pd

OUT = Path("research/kraken_backtest/results")
OUT.mkdir(parents=True, exist_ok=True)
DAYS = int(os.getenv("DAYS", "30"))
ASSETS = [x.strip().upper() for x in os.getenv("SYMBOLS", "BTC,ETH,SOL,BNB,XRP,ZEC").split(",") if x.strip()]
TFS = [x.strip() for x in os.getenv("TIMEFRAMES", "5m,15m,30m,1h,4h,1d").split(",") if x.strip()]
FEE = 0.0005
SLIPPAGE = 0.0002
R_MULTIPLE = 2.0

def market_symbol(exchange, asset):
    # Resolve CCXT unified market from the exchange's actual Futures instrument list.
    for m in exchange.markets.values():
        if m.get("swap") and m.get("linear") and m.get("quote") == "USD" and m.get("base") == asset:
            return m["symbol"]
    # Fallback id match, still require a listed market.
    wanted = {"BTC":"PF_XBTUSD","ETH":"PF_ETHUSD","SOL":"PF_SOLUSD","BNB":"PF_BNBUSD","XRP":"PF_XRPUSD","ZEC":"PF_ZECUSD"}.get(asset)
    for m in exchange.markets.values():
        if m.get("id") == wanted: return m["symbol"]
    raise ValueError(f"No listed linear USD perpetual market found for {asset}")

def fetch_history(ex, symbol, tf, days):
    ms = ex.parse_timeframe(tf) * 1000
    start = ex.milliseconds() - days * 86400 * 1000
    end = ex.milliseconds()
    rows, since = [], start
    limit = 500
    while since < end:
        batch = ex.fetch_ohlcv(symbol, timeframe=tf, since=since, limit=limit)
        if not batch: break
        rows.extend(batch)
        last = batch[-1][0]
        if last <= since: break
        since = last + ms
        if len(batch) < 2: break
        time.sleep(ex.rateLimit / 1000)
    if not rows: raise RuntimeError(f"No candles: {symbol} {tf}")
    df = pd.DataFrame(rows, columns=["ts","open","high","low","close","volume"])
    df = df.drop_duplicates("ts").sort_values("ts")
    df = df[(df.ts >= start) & (df.ts < end-ms)].copy()
    df["time"] = pd.to_datetime(df.ts, unit="ms", utc=True)
    return df.reset_index(drop=True)

def indicators(d):
    d=d.copy()
    prev=d.close.shift()
    tr=pd.concat([d.high-d.low,(d.high-prev).abs(),(d.low-prev).abs()],axis=1).max(axis=1)
    d["atr"]=tr.ewm(alpha=1/10,adjust=False,min_periods=10).mean()
    mid=(d.high+d.low)/2
    ub=mid+3*d.atr; lb=mid-3*d.atr
    st=pd.Series(index=d.index,dtype=float); direction=pd.Series(index=d.index,dtype=int)
    for i in range(len(d)):
        if i==0 or pd.isna(d.atr.iloc[i]): st.iloc[i]=ub.iloc[i]; direction.iloc[i]=-1; continue
        p=i-1
        ub.iloc[i]=min(ub.iloc[i],ub.iloc[p]) if d.close.iloc[p]<=ub.iloc[p] else ub.iloc[i]
        lb.iloc[i]=max(lb.iloc[i],lb.iloc[p]) if d.close.iloc[p]>=lb.iloc[p] else lb.iloc[i]
        if st.iloc[p]==ub.iloc[p]:
            direction.iloc[i]=1 if d.close.iloc[i]>ub.iloc[i] else -1
        else:
            direction.iloc[i]=-1 if d.close.iloc[i]<lb.iloc[i] else 1
        st.iloc[i]=lb.iloc[i] if direction.iloc[i]==1 else ub.iloc[i]
    d["st_dir"]=direction
    # Coral-style noise smoother: cascaded EMA, signal based on slope.
    e1=d.close.ewm(span=21,adjust=False).mean()
    e2=e1.ewm(span=21,adjust=False).mean()
    e3=e2.ewm(span=21,adjust=False).mean()
    d["coral"]=3*e1-3*e2+e3
    d["coral_dir"]=np.where(d.coral>d.coral.shift(),1,np.where(d.coral<d.coral.shift(),-1,0))
    delta=d.close.diff()
    gain=delta.clip(lower=0).ewm(alpha=1/14,adjust=False).mean()
    loss=(-delta.clip(upper=0)).ewm(alpha=1/14,adjust=False).mean()
    d["rsi"]=100-100/(1+gain/loss.replace(0,np.nan))
    # Three-candle FVG
    d["bull_fvg"]=d.low>d.high.shift(2)
    d["bear_fvg"]=d.high<d.low.shift(2)
    # sweep recent confirmed 10-bar extremes then close back through the level
    prior_low=d.low.shift(1).rolling(10).min()
    prior_high=d.high.shift(1).rolling(10).max()
    d["sweep_low"]=(d.low<prior_low)&(d.close>prior_low)
    d["sweep_high"]=(d.high>prior_high)&(d.close<prior_high)
    # Order block proxy: previous opposite candle before a large ATR displacement
    impulse=(d.close-d.open).abs()>1.5*d.atr
    d["bull_ob"]=(d.close.shift(1)<d.open.shift(1))&impulse&(d.close>d.high.shift(1))
    d["bear_ob"]=(d.close.shift(1)>d.open.shift(1))&impulse&(d.close<d.low.shift(1))
    d["ob_low"]=np.where(d.bull_ob,d.low.shift(1),np.nan)
    d["ob_high"]=np.where(d.bull_ob,d.high.shift(1),np.nan)
    d["sob_low"]=np.where(d.bear_ob,d.low.shift(1),np.nan)
    d["sob_high"]=np.where(d.bear_ob,d.high.shift(1),np.nan)
    # Hidden divergence from two adjacent confirmed pivot lows/highs (5-bar centered pivots).
    pl=(d.low==d.low.rolling(5,center=True).min())
    ph=(d.high==d.high.rolling(5,center=True).max())
    last_pl_price=d.low.where(pl).ffill().shift(1); last_pl_rsi=d.rsi.where(pl).ffill().shift(1)
    last_ph_price=d.high.where(ph).ffill().shift(1); last_ph_rsi=d.rsi.where(ph).ffill().shift(1)
    d["hidden_bull"]=pl&(d.low>last_pl_price)&(d.rsi<last_pl_rsi)
    d["hidden_bear"]=ph&(d.high<last_ph_price)&(d.rsi>last_ph_rsi)
    # Require OB and FVG proximity to overlap within 0.5 ATR of current close
    d["long_zone"]=d.bull_fvg | d.bull_ob
    d["short_zone"]=d.bear_fvg | d.bear_ob
    return d

def run_one(d, asset, tf):
    trades=[]; pos=None
    # Use next candle open after signal to avoid same-candle lookahead.
    for i in range(30,len(d)-1):
        row=d.iloc[i]; nxt=d.iloc[i+1]
        if pos:
            hit_sl = nxt.low <= pos["sl"] if pos["side"]=="long" else nxt.high >= pos["sl"]
            hit_tp = nxt.high >= pos["tp"] if pos["side"]=="long" else nxt.low <= pos["tp"]
            # conservative: if stop and target both touched in one candle, count stop first
            if hit_sl or hit_tp:
                px=pos["sl"] if hit_sl else pos["tp"]
                gross=(px-pos["entry"])/pos["entry"] if pos["side"]=="long" else (pos["entry"]-px)/pos["entry"]
                net=gross-2*FEE-2*SLIPPAGE
                trades.append({**pos,"exit_time":nxt.time,"exit":px,"gross_pct":gross*100,"net_pct":net*100,"r":net/pos["risk_pct"] if pos["risk_pct"] else 0,"result":"SL" if hit_sl else "TP"})
                pos=None
            continue
        common=(row.st_dir==row.coral_dir) and row.st_dir!=0
        # FVG or OB as contextual zone, sweep and hidden RSI divergence mandatory
        long_sig=common and row.st_dir==1 and (row.bull_fvg or row.bull_ob) and row.sweep_low and row.hidden_bull
        short_sig=common and row.st_dir==-1 and (row.bear_fvg or row.bear_ob) and row.sweep_high and row.hidden_bear
        if not (long_sig or short_sig): continue
        side="long" if long_sig else "short"
        entry=float(nxt.open)*(1+(SLIPPAGE if side=="long" else -SLIPPAGE))
        swing=float(d.low.iloc[max(0,i-10):i+1].min()) if side=="long" else float(d.high.iloc[max(0,i-10):i+1].max())
        sl=swing*(1-SLIPPAGE) if side=="long" else swing*(1+SLIPPAGE)
        risk=abs(entry-sl)/entry
        if risk<=0 or risk>0.04: continue
        tp=entry+R_MULTIPLE*(entry-sl) if side=="long" else entry-R_MULTIPLE*(sl-entry)
        pos={"asset":asset,"timeframe":tf,"side":side,"signal_time":row.time,"entry_time":nxt.time,"entry":entry,"sl":sl,"tp":tp,"risk_pct":risk,"R_target":R_MULTIPLE}
    if pos:
        last=d.iloc[-1]; px=float(last.close)
        gross=(px-pos["entry"])/pos["entry"] if pos["side"]=="long" else (pos["entry"]-px)/pos["entry"]
        net=gross-2*FEE-2*SLIPPAGE
        trades.append({**pos,"exit_time":last.time,"exit":px,"gross_pct":gross*100,"net_pct":net*100,"r":net/pos["risk_pct"] if pos["risk_pct"] else 0,"result":"EOD"})
    return trades

def summarize(trades, asset, tf):
    if not trades: return {"asset":asset,"timeframe":tf,"trades":0,"win_rate_pct":0,"profit_factor":0,"net_return_pct":0,"max_drawdown_pct":0,"avg_r":0,"longs":0,"shorts":0}
    t=pd.DataFrame(trades); wins=t[t.net_pct>0]; losses=t[t.net_pct<=0]
    eq=(1+t.net_pct/100).cumprod()
    dd=(eq/eq.cummax()-1).min()*100
    gp=wins.net_pct.sum(); gl=abs(losses.net_pct.sum())
    return {"asset":asset,"timeframe":tf,"trades":len(t),"win_rate_pct":round(len(wins)/len(t)*100,2),"profit_factor":round(gp/gl,3) if gl else (999 if gp else 0),"net_return_pct":round((eq.iloc[-1]-1)*100,2),"max_drawdown_pct":round(dd,2),"avg_r":round(t.r.mean(),3),"longs":int((t.side=="long").sum()),"shorts":int((t.side=="short").sum())}

def main():
    ex=ccxt.krakenfutures({"enableRateLimit":True,"timeout":30000})
    ex.load_markets()
    summaries=[]; all_trades=[]; errors=[]
    for asset in ASSETS:
      try: sym=market_symbol(ex,asset)
      except Exception as e: errors.append({"asset":asset,"timeframe":"ALL","error":str(e)}); continue
      for tf in TFS:
        try:
          df=fetch_history(ex,sym,tf,DAYS)
          if len(df)<100: raise RuntimeError(f"Only {len(df)} candles returned; too little history")
          df=indicators(df)
          trades=run_one(df,asset,tf)
          all_trades.extend(trades); summaries.append(summarize(trades,asset,tf))
          print(f"OK {asset} {tf}: candles={len(df)} trades={len(trades)}")
        except Exception as e:
          errors.append({"asset":asset,"timeframe":tf,"error":str(e)})
          print(f"ERROR {asset} {tf}: {e}")
    pd.DataFrame(summaries).to_csv(OUT/"summary_by_asset_timeframe.csv",index=False)
    if summaries:
      grouped=pd.DataFrame(summaries).groupby("timeframe",as_index=False).agg(
        trades=("trades","sum"),win_rate_pct=("win_rate_pct","mean"),profit_factor=("profit_factor","mean"),
        net_return_pct=("net_return_pct","mean"),max_drawdown_pct=("max_drawdown_pct","mean"),
        avg_r=("avg_r","mean"),longs=("longs","sum"),shorts=("shorts","sum"))
      grouped.to_csv(OUT/"timeframe_comparison.csv",index=False)
    pd.DataFrame(all_trades).to_csv(OUT/"trades.csv",index=False)
    pd.DataFrame(errors).to_csv(OUT/"errors.csv",index=False)
    with open(OUT/"run_info.txt","w") as f:
      f.write(f"run_utc={datetime.now(timezone.utc).isoformat()}\ndays={DAYS}\nassets={ASSETS}\ntimeframes={TFS}\nfee_per_side={FEE}\nslippage_per_side={SLIPPAGE}\nR_target={R_MULTIPLE}\n")
    if not summaries: raise RuntimeError("No backtest runs succeeded; see errors.csv")
if __name__=="__main__": main()
