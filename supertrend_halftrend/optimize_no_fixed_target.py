#!/usr/bin/env python3
"""Controlled optimization: SHORT 15m + LONG 45m, no fixed profit target."""
import json, sys
from pathlib import Path
import pandas as pd
import backtest_four_way as bt
DATA=Path(sys.argv[1] if len(sys.argv)>1 else "optimization_data")
OUT=Path(sys.argv[2] if len(sys.argv)>2 else "optimization_results")
OUT.mkdir(parents=True,exist_ok=True)
FEE_SLIP=2*(bt.FEE_PER_SIDE+bt.SLIPPAGE_PER_SIDE)
VARIANTS=[
 {"name":"baseline_ST3_SL1.5","st_mult":3.0,"stop_atr":1.5,"ema_filter":False},
 {"name":"ST2.5_SL1.5","st_mult":2.5,"stop_atr":1.5,"ema_filter":False},
 {"name":"ST3.5_SL1.5","st_mult":3.5,"stop_atr":1.5,"ema_filter":False},
 {"name":"ST3_SL2.0","st_mult":3.0,"stop_atr":2.0,"ema_filter":False},
 {"name":"ST3_EMA20_filter","st_mult":3.0,"stop_atr":1.5,"ema_filter":True},
]
def prep(raw,mult,minutes):
 x=raw if minutes==15 else bt.resample_ohlcv(raw,minutes)
 bt.SUPERTREND_MULT=mult
 df=bt.prepare(x)
 df["ema20"]=df.close.ewm(span=20,adjust=False,min_periods=20).mean()
 return df
def sim(df,symbol,tf,side,v):
 longs,shorts=bt.build_signals(df,True); sig=longs if side=="LONG" else shorts
 sign=1 if side=="LONG" else -1; trades=[]; i=1; n=len(df)
 while i<n-2:
  if not sig[i] or not pd.notna(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
   i+=1; continue
  if v["ema_filter"]:
   ema=float(df.ema20.iloc[i]); close=float(df.close.iloc[i])
   if (sign==1 and close<=ema) or (sign==-1 and close>=ema):
    i+=1; continue
  ei=i+1; entry=float(df.open.iloc[ei]); risk=v["stop_atr"]*float(df.atr.iloc[i])
  if entry<=0 or risk<=0: i+=1; continue
  stop=entry-sign*risk; exit_i=None; exit_px=None; reason=None
  # No fixed TP: close on initial ATR stop or confirmed opposite strict flip, filled next candle open.
  for k in range(ei,n-1):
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
  trades.append({"symbol":symbol,"timeframe":tf,"side":side,"variant":v["name"],
   "signal_time":df.timestamp.iloc[i].isoformat(),"entry_time":df.timestamp.iloc[ei].isoformat(),
   "exit_time":df.timestamp.iloc[exit_i].isoformat(),"entry":entry,"exit":exit_px,"stop":stop,
   "exit_reason":reason,"gross_return_pct":gross*100,"net_return_pct":net*100})
  i=exit_i+1
 return trades
def metrics(rows):
 if not rows:return {"trades":0}
 d=pd.DataFrame(rows).sort_values("exit_time")
 closed=d[d.exit_reason!="EOD"]; pnl=closed.net_return_pct
 wins=pnl[pnl>0]; losses=pnl[pnl<0]
 eq=pnl.reset_index(drop=True).cumsum(); dd=(eq.cummax()-eq).max() if len(eq) else 0
 gross_profit=float(wins.sum()); gross_loss=abs(float(losses.sum()))
 return {"trades":len(d),"closed_trades":len(closed),"open_at_end":int((d.exit_reason=="EOD").sum()),
  "profitable_trades":int((pnl>0).sum()),"losing_trades":int((pnl<0).sum()),
  "win_rate_pct":round(float((pnl>0).mean()*100),2) if len(pnl) else 0,
  "net_sum_pct":round(float(pnl.sum()),3),"avg_net_trade_pct":round(float(pnl.mean()),4) if len(pnl) else 0,
  "profit_factor":round(gross_profit/gross_loss,3) if gross_loss else None,
  "max_drawdown_pct_points":round(float(dd),3),
  "avg_win_pct":round(float(wins.mean()),3) if len(wins) else 0,
  "avg_loss_pct":round(float(losses.mean()),3) if len(losses) else 0,
  "exit_reasons":{str(k):int(v) for k,v in d.exit_reason.value_counts().items()}}
def main():
 universe=json.loads((DATA/"universe_current.json").read_text()); all_rows=[]; summary={}
 for side,tf,mins in [("SHORT","15m",15),("LONG","45m",45)]:
  for v in VARIANTS:
   rows=[]
   for item in universe:
    path=DATA/f'{item["file_symbol"]}_15m.csv'
    if not path.exists(): continue
    raw=pd.read_csv(path); raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
    if len(raw)<100: continue
    df=prep(raw,v["st_mult"],mins)
    rows.extend(sim(df,item["symbol"],tf,side,v))
   key=f"{side}_{tf}_{v['name']}"; summary[key]=metrics(rows); all_rows.extend(rows)
   print(key,json.dumps(summary[key],ensure_ascii=False),flush=True)
 pd.DataFrame(all_rows).to_csv(OUT/"optimization_trades.csv",index=False)
 # Month-by-month validation table for each variant and side
 d=pd.DataFrame(all_rows)
 monthly=[]
 if not d.empty:
  d["exit_month"]=pd.to_datetime(d.exit_time,utc=True).dt.strftime("%Y-%m")
  for (side,tf,var,month),g in d.groupby(["side","timeframe","variant","exit_month"]):
   m=metrics(g.to_dict("records")); monthly.append({"side":side,"timeframe":tf,"variant":var,"month":month,**m})
 pd.DataFrame(monthly).to_csv(OUT/"monthly_validation.csv",index=False)
 settings={"universe":"current top 15 crypto perpetuals by 24h quote volume plus BTC (same selection rule as prior run)",
  "symbols":[x["symbol"] for x in universe],"history_days":180,
  "timeframes":{"SHORT":"15m","LONG":"45m"},
  "signal":"strict simultaneous Supertrend and HalfTrend direction flip; next candle open entry",
  "supertrend_atr":10,"halftrend_amplitude":2,"stop_variants_atr":[1.5,2.0],
  "supertrend_multipliers":[2.5,3.0,3.5],"ema_filter":"optional EMA20 close-side confirmation",
  "exit":"NO fixed profit target; exit on initial ATR stop or opposite strict Supertrend+HalfTrend flip, filled next candle open",
  "fees_slippage_round_trip_pct":FEE_SLIP*100,
  "btc_alignment_filter":"none",
  "returns":"unleveraged price returns after estimated round-trip fees/slippage; trade returns are summed, not compounded",
  "caveats":["Current top-volume universe has survivorship/universe-selection bias.","No funding, liquidation, portfolio sizing, or exchange fill simulation.","HalfTrend implementation parity with a specific TradingView source is not independently verified.","End-of-data trades are excluded from closed-trade win-rate and profit-factor statistics."]}
 (OUT/"optimization_summary.json").write_text(json.dumps({"settings":settings,"results":summary},indent=2,ensure_ascii=False))
 print("OUTPUT_READY",flush=True)
if __name__=="__main__":main()
