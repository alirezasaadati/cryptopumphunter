#!/usr/bin/env python3
"""Isolated RSI(14) confirmation test for Kraken Supertrend + HalfTrend."""
import json, sys
from pathlib import Path
import pandas as pd
import backtest_four_way as bt

DATA=Path(sys.argv[1] if len(sys.argv)>1 else "optimization_data")
OUT=Path(sys.argv[2] if len(sys.argv)>2 else "rsi_results")
OUT.mkdir(parents=True,exist_ok=True)
FEE_SLIP=2*(bt.FEE_PER_SIDE+bt.SLIPPAGE_PER_SIDE)

def prep(raw, minutes):
    x=raw if minutes==15 else bt.resample_ohlcv(raw,minutes)
    bt.SUPERTREND_MULT=3.0
    df=bt.prepare(x)
    delta=df.close.diff()
    gain=delta.clip(lower=0)
    loss=-delta.clip(upper=0)
    avg_gain=gain.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    avg_loss=loss.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    rs=avg_gain/avg_loss.replace(0, float("nan"))
    df["rsi14"]=100-(100/(1+rs))
    df.loc[(avg_loss==0)&(avg_gain>0),"rsi14"]=100
    df.loc[(avg_gain==0)&(avg_loss>0),"rsi14"]=0
    return df

def sim(df,symbol,tf,side,use_rsi):
    longs,shorts=bt.build_signals(df,True)
    sig=longs if side=="LONG" else shorts
    sign=1 if side=="LONG" else -1
    trades=[]; i=1; n=len(df)
    while i<n-2:
        if not sig[i] or not pd.notna(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
            i+=1; continue
        if use_rsi:
            prev=df.rsi14.iloc[i-1]; curr=df.rsi14.iloc[i]
            if not (pd.notna(prev) and pd.notna(curr)):
                i+=1; continue
            # Confirm the direction with a closed-candle RSI(14) cross of 50.
            confirmed=(prev<=50 and curr>50) if sign==1 else (prev>=50 and curr<50)
            if not confirmed:
                i+=1; continue
        entry_i=i+1
        entry=float(df.open.iloc[entry_i])
        risk=1.5*float(df.atr.iloc[i])
        if entry<=0 or risk<=0:
            i+=1; continue
        stop=entry-sign*risk
        exit_i=None; exit_px=None; reason=None
        for k in range(entry_i,n-1):
            hi=float(df.high.iloc[k]); lo=float(df.low.iloc[k])
            stop_hit=(lo<=stop) if sign==1 else (hi>=stop)
            if stop_hit:
                exit_i=k; exit_px=stop; reason="SL"; break
            opp=(shorts[k] if sign==1 else longs[k])
            if opp:
                exit_i=k+1; exit_px=float(df.open.iloc[exit_i]); reason="OPPOSITE_SIGNAL"; break
        if exit_i is None:
            exit_i=n-1; exit_px=float(df.close.iloc[-1]); reason="EOD"
        gross=sign*(exit_px-entry)/entry
        net=gross-FEE_SLIP
        trades.append({"symbol":symbol,"timeframe":tf,"side":side,
            "variant":"RSI14_cross50" if use_rsi else "baseline_no_RSI",
            "signal_time":df.timestamp.iloc[i].isoformat(),
            "entry_time":df.timestamp.iloc[entry_i].isoformat(),
            "exit_time":df.timestamp.iloc[exit_i].isoformat(),
            "entry":entry,"exit":exit_px,"stop":stop,"rsi14_at_signal":float(df.rsi14.iloc[i]),
            "exit_reason":reason,"gross_return_pct":gross*100,"net_return_pct":net*100})
        i=exit_i+1
    return trades

def metrics(rows):
    if not rows:return {"trades":0,"closed_trades":0,"win_rate_pct":0,"net_sum_pct":0,"profit_factor":None,"max_drawdown_pct_points":0}
    d=pd.DataFrame(rows).sort_values("exit_time")
    closed=d[d.exit_reason!="EOD"]; pnl=closed.net_return_pct
    wins=pnl[pnl>0]; losses=pnl[pnl<0]
    eq=pnl.reset_index(drop=True).cumsum()
    dd=(eq.cummax()-eq).max() if len(eq) else 0
    gp=float(wins.sum()); gl=abs(float(losses.sum()))
    return {"trades":len(d),"closed_trades":len(closed),"open_at_end":int((d.exit_reason=="EOD").sum()),
        "wins":int((pnl>0).sum()),"losses":int((pnl<0).sum()),
        "win_rate_pct":round(float((pnl>0).mean()*100),2) if len(pnl) else 0,
        "net_sum_pct":round(float(pnl.sum()),3),
        "avg_net_trade_pct":round(float(pnl.mean()),4) if len(pnl) else 0,
        "profit_factor":round(gp/gl,3) if gl else None,
        "max_drawdown_pct_points":round(float(dd),3),
        "exit_reasons":{str(k):int(v) for k,v in d.exit_reason.value_counts().items()}}

def main():
    universe=json.loads((DATA/"universe_current.json").read_text())
    all_rows=[]; summary={}
    for side,tf,mins in [("SHORT","15m",15),("LONG","45m",45)]:
        for use_rsi in (False,True):
            rows=[]
            for item in universe:
                path=DATA/f'{item["file_symbol"]}_15m.csv'
                if not path.exists(): continue
                raw=pd.read_csv(path); raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
                if len(raw)<100: continue
                df=prep(raw,mins)
                rows.extend(sim(df,item["symbol"],tf,side,use_rsi))
            key=f"{side}_{tf}_{'RSI14_cross50' if use_rsi else 'baseline'}"
            summary[key]=metrics(rows); all_rows.extend(rows)
            print(key,json.dumps(summary[key],ensure_ascii=False),flush=True)
    pd.DataFrame(all_rows).to_csv(OUT/"rsi_comparison_trades.csv",index=False)
    d=pd.DataFrame(all_rows); monthly=[]
    if not d.empty:
        d["exit_month"]=pd.to_datetime(d.exit_time,utc=True).dt.strftime("%Y-%m")
        for (side,tf,var,month),g in d.groupby(["side","timeframe","variant","exit_month"]):
            monthly.append({"side":side,"timeframe":tf,"variant":var,"month":month,**metrics(g.to_dict("records"))})
    pd.DataFrame(monthly).to_csv(OUT/"rsi_monthly_validation.csv",index=False)
    settings={"universe":"same dynamic Kraken perpetual selection rule: BTC plus top 15 crypto perpetuals by current 24h quote volume",
      "history_days":180,"timeframes":{"SHORT":"15m","LONG":"45m"},
      "base_entry":"strict simultaneous Supertrend and HalfTrend direction flip on closed candle; next candle open entry",
      "rsi":"Wilder RSI(14), calculated only from closed candles; LONG requires prior RSI <=50 and signal-candle RSI >50; SHORT requires prior RSI >=50 and signal-candle RSI <50",
      "supertrend_atr":10,"supertrend_multiplier":3.0,"halftrend_amplitude":2,"stop_atr":1.5,
      "exit":"initial ATR stop or opposite strict Supertrend+HalfTrend flip, filled next candle open; no fixed target",
      "fees_slippage_round_trip_pct":FEE_SLIP*100,"btc_alignment_filter":"none",
      "returns":"unleveraged per-trade price returns after estimated round-trip fees/slippage; summed, not compounded",
      "comparison":"identical baseline and RSI-only confirmation; no other filters or parameters changed",
      "caveats":["Current top-volume universe has survivorship/universe-selection bias.","No funding, liquidation, portfolio sizing, or exchange fill simulation.","HalfTrend parity with a specific TradingView script is not independently verified.","EOD positions excluded from closed-trade win rate and profit factor."]}
    (OUT/"rsi_comparison_summary.json").write_text(json.dumps({"settings":settings,"results":summary},indent=2,ensure_ascii=False))
    print("OUTPUT_READY",flush=True)
if __name__=="__main__": main()
