"""Sequential, stateful Kraken Futures research backtest. No live orders."""
import os, time
from datetime import datetime, timezone
from pathlib import Path
import ccxt
import numpy as np
import pandas as pd

OUT = Path("research/kraken_backtest/results")
OUT.mkdir(parents=True, exist_ok=True)
DAYS = int(os.getenv("DAYS", "30"))
ASSETS = [x.strip().upper() for x in os.getenv("SYMBOLS", "BTC,ETH,SOL,BNB,XRP,ZEC").split(",") if x.strip()]
TFS = [x.strip() for x in os.getenv("TIMEFRAMES", "5m,15m,30m,1h,4h,1d").split(",") if x.strip()]
FEE, SLIPPAGE, R_MULTIPLE = 0.0005, 0.0002, 2.0
STAGE_TTL = 100

def market_symbol(ex, asset):
    for m in ex.markets.values():
        if m.get("swap") and m.get("linear") and m.get("quote") == "USD" and m.get("base") == asset:
            return m["symbol"]
    wanted = {"BTC":"PF_XBTUSD","ETH":"PF_ETHUSD","SOL":"PF_SOLUSD","BNB":"PF_BNBUSD","XRP":"PF_XRPUSD","ZEC":"PF_ZECUSD"}.get(asset)
    for m in ex.markets.values():
        if m.get("id") == wanted: return m["symbol"]
    raise ValueError(f"No listed linear USD perpetual market found for {asset}")

def fetch_history(ex, symbol, tf, days):
    # Kraken Futures does not expose native 2m/3m intervals. Fetch 1m and
    # aggregate only complete, UTC-aligned buckets to avoid partial candles.
    source_tf = "1m" if tf in ("2m", "3m") else tf
    ms = ex.parse_timeframe(source_tf) * 1000
    start, end = ex.milliseconds() - days*86400000, ex.milliseconds()
    rows, since = [], start
    while since < end:
        batch = ex.fetch_ohlcv(symbol, timeframe=source_tf, since=since, limit=500)
        if not batch: break
        rows.extend(batch)
        last = batch[-1][0]
        if last <= since: break
        since = last + ms
        if len(batch) < 2: break
        time.sleep(ex.rateLimit/1000)
    if not rows: raise RuntimeError(f"No candles: {symbol} {tf}")
    d = pd.DataFrame(rows, columns=["ts","open","high","low","close","volume"])
    d = d.drop_duplicates("ts").sort_values("ts")
    d = d[(d.ts >= start) & (d.ts < end-ms)].copy()
    if tf in ("2m", "3m"):
        width = ex.parse_timeframe(tf) * 1000
        d["bucket"] = (d.ts // width) * width
        agg = d.groupby("bucket", sort=True).agg(
            open=("open", "first"), high=("high", "max"), low=("low", "min"),
            close=("close", "last"), volume=("volume", "sum"), n=("ts", "count"),
            first_ts=("ts", "min"), last_ts=("ts", "max")
        )
        # Require every constituent 1m candle and exact contiguous timestamps.
        agg = agg[(agg.n == int(tf[:-1])) &
                  (agg.first_ts == agg.index) &
                  (agg.last_ts == agg.index + (int(tf[:-1])-1)*60000)]
        d = agg.rename_axis("ts").reset_index()[["ts","open","high","low","close","volume"]]
    d["time"] = pd.to_datetime(d.ts, unit="ms", utc=True)
    return d.reset_index(drop=True)

def indicators(d):
    d=d.copy()
    prev=d.close.shift()
    tr=pd.concat([d.high-d.low,(d.high-prev).abs(),(d.low-prev).abs()],axis=1).max(axis=1)
    d["atr"]=tr.ewm(alpha=1/10,adjust=False,min_periods=10).mean()
    mid=(d.high+d.low)/2
    raw_u, raw_l = mid+3*d.atr, mid-3*d.atr
    fu, fl = raw_u.copy(), raw_l.copy()
    stdir=np.zeros(len(d),dtype=int)
    for i in range(1,len(d)):
        if pd.isna(d.atr.iloc[i]): continue
        fu.iloc[i] = min(raw_u.iloc[i],fu.iloc[i-1]) if d.close.iloc[i-1] <= fu.iloc[i-1] else raw_u.iloc[i]
        fl.iloc[i] = max(raw_l.iloc[i],fl.iloc[i-1]) if d.close.iloc[i-1] >= fl.iloc[i-1] else raw_l.iloc[i]
        if stdir[i-1] <= 0: stdir[i] = 1 if d.close.iloc[i] > fu.iloc[i] else -1
        else: stdir[i] = -1 if d.close.iloc[i] < fl.iloc[i] else 1
    d["st_dir"]=stdir
    e1=d.close.ewm(span=21,adjust=False).mean()
    e2=e1.ewm(span=21,adjust=False).mean()
    e3=e2.ewm(span=21,adjust=False).mean()
    d["coral"]=3*e1-3*e2+e3
    d["coral_dir"]=np.sign(d.coral.diff()).fillna(0).astype(int)
    delta=d.close.diff()
    gain=delta.clip(lower=0).ewm(alpha=1/14,adjust=False).mean()
    loss=(-delta.clip(upper=0)).ewm(alpha=1/14,adjust=False).mean()
    d["rsi"]=100-100/(1+gain/loss.replace(0,np.nan))
    d["bull_fvg"]=d.low>d.high.shift(2)
    d["bear_fvg"]=d.high<d.low.shift(2)
    prior_low=d.low.shift(1).rolling(10).min()
    prior_high=d.high.shift(1).rolling(10).max()
    d["sweep_low"]=(d.low<prior_low)&(d.close>prior_low)
    d["sweep_high"]=(d.high>prior_high)&(d.close<prior_high)
    impulse=(d.close-d.open).abs()>1.5*d.atr
    d["bull_ob"]=(d.close.shift(1)<d.open.shift(1))&impulse&(d.close>d.high.shift(1))
    d["bear_ob"]=(d.close.shift(1)>d.open.shift(1))&impulse&(d.close<d.low.shift(1))
    # Confirm a 5-bar pivot only after its two right-hand candles have closed.
    d["pivot_low_confirm"] = d.low.shift(2).eq(d.low.rolling(5).min())
    d["pivot_high_confirm"] = d.high.shift(2).eq(d.high.rolling(5).max())
    d["pivot_low_price"]=d.low.shift(2)
    d["pivot_high_price"]=d.high.shift(2)
    d["pivot_low_rsi"]=d.rsi.shift(2)
    d["pivot_high_rsi"]=d.rsi.shift(2)
    return d

def run_one(d, asset, tf):
    trades=[]; pos=None
    state=None
    counts={k:0 for k in ["direction","fvg","sweep","order_block","ob_retest","divergence","entry"]}
    prev_pivot_low=None; prev_pivot_high=None
    for i in range(35,len(d)-1):
        row=d.iloc[i]; nxt=d.iloc[i+1]
        if pos:
            hit_sl = nxt.low <= pos["sl"] if pos["side"]=="long" else nxt.high >= pos["sl"]
            hit_tp = nxt.high >= pos["tp"] if pos["side"]=="long" else nxt.low <= pos["tp"]
            if hit_sl or hit_tp:
                px=pos["sl"] if hit_sl else pos["tp"]
                gross=(px-pos["entry"])/pos["entry"] if pos["side"]=="long" else (pos["entry"]-px)/pos["entry"]
                net=gross-2*FEE-2*SLIPPAGE
                trades.append({**pos,"exit_time":nxt.time,"exit":px,"gross_pct":gross*100,"net_pct":net*100,"result":"SL" if hit_sl else "TP"})
                pos=None
            continue

        direction = int(row.st_dir) if row.st_dir==row.coral_dir and row.st_dir!=0 else 0
        # A trend change invalidates the old setup and starts a fresh sequence.
        if direction == 0:
            if state and i-state["last_step"]>STAGE_TTL: state=None
        elif state is None or state["direction"] != direction:
            state={"direction":direction,"stage":"trend","start":i,"last_step":i}
            counts["direction"]+=1

        if not state: 
            # Keep pivot memory updated even before an active setup.
            if row.pivot_low_confirm and pd.notna(row.pivot_low_price) and pd.notna(row.pivot_low_rsi):
                prev_pivot_low=(float(row.pivot_low_price),float(row.pivot_low_rsi))
            if row.pivot_high_confirm and pd.notna(row.pivot_high_price) and pd.notna(row.pivot_high_rsi):
                prev_pivot_high=(float(row.pivot_high_price),float(row.pivot_high_rsi))
            continue
        if i-state["last_step"]>STAGE_TTL:
            state=None
            continue
        side=state["direction"]

        # Stage 1: trend direction already established by SuperTrend + Coral.
        # Stage 2: wait for an FVG formed later in that trend; retain its zone.
        if state["stage"]=="trend":
            if (side==1 and row.bull_fvg) or (side==-1 and row.bear_fvg):
                state.update(stage="fvg",fvg_bar=i,fvg_low=float(d.high.iloc[i-2] if side==1 else row.high),fvg_high=float(row.low if side==1 else d.low.iloc[i-2]),last_step=i)
                if state["fvg_low"]>state["fvg_high"]:
                    state["fvg_low"],state["fvg_high"]=state["fvg_high"],state["fvg_low"]
                counts["fvg"]+=1

        # Stage 3: after FVG, wait for a liquidity sweep in the trend direction.
        if state and state["stage"]=="fvg":
            swept=bool(row.sweep_low) if side==1 else bool(row.sweep_high)
            if swept:
                state.update(stage="sweep",sweep_bar=i,sweep_extreme=float(row.low if side==1 else row.high),last_step=i)
                counts["sweep"]+=1

        # Stage 4: after sweep, identify a valid opposing candle + displacement OB.
        if state and state["stage"]=="sweep":
            valid=bool(row.bull_ob) if side==1 else bool(row.bear_ob)
            if valid:
                ob_idx=i-1
                state.update(stage="order_block",ob_bar=i,ob_low=float(d.low.iloc[ob_idx]),ob_high=float(d.high.iloc[ob_idx]),last_step=i)
                counts["order_block"]+=1

        # Stage 5: price must return to the stored OB zone; do not require all events on same candle.
        if state and state["stage"]=="order_block":
            touched = row.low<=state["ob_high"] and row.high>=state["ob_low"]
            # Invalidate if price closes decisively through the OB before retest confirmation.
            broken = row.close<state["ob_low"] if side==1 else row.close>state["ob_high"]
            if broken:
                state=None
            elif touched and i>state["ob_bar"]:
                state.update(stage="ob_retest",retest_bar=i,last_step=i)
                counts["ob_retest"]+=1

        # Stage 6: wait for hidden divergence after the OB retest, using confirmed pivots.
        if state and state["stage"]=="ob_retest":
            div=False
            if side==1 and row.pivot_low_confirm and pd.notna(row.pivot_low_price) and pd.notna(row.pivot_low_rsi):
                cur=(float(row.pivot_low_price),float(row.pivot_low_rsi))
                div=bool(prev_pivot_low and cur[0]>prev_pivot_low[0] and cur[1]<prev_pivot_low[1])
                prev_pivot_low=cur
            elif side==-1 and row.pivot_high_confirm and pd.notna(row.pivot_high_price) and pd.notna(row.pivot_high_rsi):
                cur=(float(row.pivot_high_price),float(row.pivot_high_rsi))
                div=bool(prev_pivot_high and cur[0]<prev_pivot_high[0] and cur[1]>prev_pivot_high[1])
                prev_pivot_high=cur
            if div:
                state.update(stage="divergence",div_bar=i,last_step=i)
                counts["divergence"]+=1

        # Stage 7: enter on the next candle open once the ordered checklist is complete.
        if state and state["stage"]=="divergence":
            side_name="long" if side==1 else "short"
            entry=float(nxt.open)*(1+(SLIPPAGE if side==1 else -SLIPPAGE))
            swing=state["sweep_extreme"]
            ob_edge=state["ob_low"] if side==1 else state["ob_high"]
            stop_ref=min(swing,ob_edge) if side==1 else max(swing,ob_edge)
            sl=stop_ref*(1-SLIPPAGE if side==1 else 1+SLIPPAGE)
            risk=abs(entry-sl)/entry
            if 0<risk<=0.04:
                tp=entry+R_MULTIPLE*(entry-sl) if side==1 else entry-R_MULTIPLE*(sl-entry)
                pos={"asset":asset,"timeframe":tf,"side":side_name,"signal_time":row.time,"entry_time":nxt.time,"entry":entry,"sl":sl,"tp":tp,"risk_pct":risk,"R_target":R_MULTIPLE,"fvg_low":state["fvg_low"],"fvg_high":state["fvg_high"],"sweep_extreme":swing,"ob_low":state["ob_low"],"ob_high":state["ob_high"]}
                counts["entry"]+=1
            state=None

        # Keep pivot history current, including when a stage did not consume it.
        if row.pivot_low_confirm and pd.notna(row.pivot_low_price) and pd.notna(row.pivot_low_rsi):
            prev_pivot_low=(float(row.pivot_low_price),float(row.pivot_low_rsi))
        if row.pivot_high_confirm and pd.notna(row.pivot_high_price) and pd.notna(row.pivot_high_rsi):
            prev_pivot_high=(float(row.pivot_high_price),float(row.pivot_high_rsi))

    if pos:
        last=d.iloc[-1]; px=float(last.close)
        gross=(px-pos["entry"])/pos["entry"] if pos["side"]=="long" else (pos["entry"]-px)/pos["entry"]
        net=gross-2*FEE-2*SLIPPAGE
        trades.append({**pos,"exit_time":last.time,"exit":px,"gross_pct":gross*100,"net_pct":net*100,"result":"EOD"})
    return trades,counts

def summarize(trades, asset, tf):
    if not trades: return {"asset":asset,"timeframe":tf,"trades":0,"win_rate_pct":0,"profit_factor":0,"net_return_pct":0,"max_drawdown_pct":0,"avg_net_pct":0,"longs":0,"shorts":0}
    t=pd.DataFrame(trades); wins=t[t.net_pct>0]; losses=t[t.net_pct<=0]
    eq=(1+t.net_pct/100).cumprod(); dd=(eq/eq.cummax()-1).min()*100
    gp=wins.net_pct.sum(); gl=abs(losses.net_pct.sum())
    return {"asset":asset,"timeframe":tf,"trades":len(t),"win_rate_pct":round(len(wins)/len(t)*100,2),"profit_factor":round(gp/gl,3) if gl else (999 if gp else 0),"net_return_pct":round((eq.iloc[-1]-1)*100,2),"max_drawdown_pct":round(dd,2),"avg_net_pct":round(t.net_pct.mean(),3),"longs":int((t.side=="long").sum()),"shorts":int((t.side=="short").sum())}

def main():
    ex=ccxt.krakenfutures({"enableRateLimit":True,"timeout":30000}); ex.load_markets()
    summaries=[]; all_trades=[]; errors=[]; diagnostics=[]
    for asset in ASSETS:
        try: sym=market_symbol(ex,asset)
        except Exception as e:
            errors.append({"asset":asset,"timeframe":"ALL","error":str(e)}); continue
        for tf in TFS:
            try:
                df=fetch_history(ex,sym,tf,DAYS)
                if len(df)<100: raise RuntimeError(f"Only {len(df)} candles returned; too little history")
                df=indicators(df)
                trades,counts=run_one(df,asset,tf)
                all_trades.extend(trades); summaries.append(summarize(trades,asset,tf))
                diagnostics.append({"asset":asset,"timeframe":tf,"candles":len(df),**counts})
                print(f"OK {asset} {tf}: candles={len(df)} trades={len(trades)} stages={counts}")
            except Exception as e:
                errors.append({"asset":asset,"timeframe":tf,"error":str(e)})
                print(f"ERROR {asset} {tf}: {e}")
    pd.DataFrame(summaries).to_csv(OUT/"summary_by_asset_timeframe.csv",index=False)
    if all_trades:
        # Recompute portfolio-level metrics from every raw trade in each TF;
        # never average asset-level win rates or profit factors.
        raw = pd.DataFrame(all_trades)
        comparison = []
        for tf in TFS:
            part = raw[raw.timeframe == tf]
            if part.empty:
                comparison.append({"timeframe":tf,"trades":0,"win_rate_pct":0,"profit_factor":0,
                                   "net_return_pct":0,"max_drawdown_pct":0,
                                   "longs":0,"shorts":0})
            else:
                metrics = summarize(part.to_dict("records"), "ALL", tf)
                comparison.append({k:metrics[k] for k in
                                   ["timeframe","trades","win_rate_pct","profit_factor",
                                    "net_return_pct","max_drawdown_pct","longs","shorts"]})
        pd.DataFrame(comparison).to_csv(OUT/"timeframe_comparison.csv",index=False)
    else:
        pd.DataFrame(columns=["timeframe","trades","win_rate_pct","profit_factor",
                              "net_return_pct","max_drawdown_pct","longs","shorts"]).to_csv(
                                  OUT/"timeframe_comparison.csv",index=False)
    pd.DataFrame(all_trades).to_csv(OUT/"trades.csv",index=False)
    pd.DataFrame(errors).to_csv(OUT/"errors.csv",index=False)
    pd.DataFrame(diagnostics).to_csv(OUT/"stage_diagnostics.csv",index=False)
    with open(OUT/"run_info.txt","w") as f:
        f.write(f"run_utc={datetime.now(timezone.utc).isoformat()}\ndays={DAYS}\nassets={ASSETS}\ntimeframes={TFS}\nfee_per_side={FEE}\nslippage_per_side={SLIPPAGE}\nR_target={R_MULTIPLE}\nsequence=trend->FVG->liquidity_sweep->order_block->OB_retest->hidden_divergence->entry\n")
    if not summaries: raise RuntimeError("No backtest runs succeeded; see errors.csv")

if __name__=="__main__": main()
