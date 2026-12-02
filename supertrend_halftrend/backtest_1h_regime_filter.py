#!/usr/bin/env python3
"""Out-of-sample-style 1h regime filter test for Kraken Supertrend+HalfTrend."""
import json, sys
from pathlib import Path
import pandas as pd
import backtest_four_way as bt

DATA=Path(sys.argv[1] if len(sys.argv)>1 else "optimization_data")
OUT=Path(sys.argv[2] if len(sys.argv)>2 else "regime_results")
OUT.mkdir(parents=True,exist_ok=True)
COST=2*(bt.FEE_PER_SIDE+bt.SLIPPAGE_PER_SIDE)
CONFIGS=[
 {"name":"BASE_NO_FILTER_SL1.5","stop_atr":1.5,"filter":"none"},
 {"name":"EMA50_SIDE_SL1.5","stop_atr":1.5,"filter":"ema50"},
 {"name":"EMA50_200_ALIGNMENT_SL1.5","stop_atr":1.5,"filter":"ema50_200"},
 {"name":"EMA50_200_ALIGNMENT_SL2.0","stop_atr":2.0,"filter":"ema50_200"},
]
def indicators(raw, tf):
 x=raw if tf=="15m" else bt.resample_ohlcv(raw,45)
 bt.SUPERTREND_MULT=3.0
 d=bt.prepare(x)
 return d
def make_regime(raw):
 h=bt.resample_ohlcv(raw,60).copy()
 h["ema50"]=h.close.ewm(span=50,adjust=False,min_periods=50).mean()
 h["ema200"]=h.close.ewm(span=200,adjust=False,min_periods=200).mean()
 h["bull50"]=h.close>h.ema50
 h["bear50"]=h.close<h.ema50
 h["bull200"]=h.ema50>h.ema200
 h["bear200"]=h.ema50<h.ema200
 # Shift one full 1h bar: only use a fully closed hourly candle.
 h["regime_time"]=h.timestamp+pd.Timedelta(hours=1)
 return h[["regime_time","bull50","bear50","bull200","bear200"]].sort_values("regime_time")
def sim(d, regime, symbol, side, tf, cfg):
 longs,shorts=bt.build_signals(d,True)
 sign=1 if side=="LONG" else -1
 sig=longs if sign==1 else shorts
 joined=pd.merge_asof(d[["timestamp"]].copy(),regime,left_on="timestamp",right_on="regime_time",direction="backward")
 rows=[]; i=1; n=len(d)
 while i<n-2:
  if not sig[i] or not pd.notna(d.atr.iloc[i]) or d.atr.iloc[i]<=0:
   i+=1; continue
  r=joined.iloc[i]
  filt=cfg["filter"]
  if filt=="ema50" and not bool(r.bull50 if sign==1 else r.bear50):
   i+=1; continue
  if filt=="ema50_200" and not bool((r.bull50 and r.bull200) if sign==1 else (r.bear50 and r.bear200)):
   i+=1; continue
  ei=i+1; entry=float(d.open.iloc[ei]); risk=cfg["stop_atr"]*float(d.atr.iloc[i])
  if entry<=0 or risk<=0: i+=1; continue
  stop=entry-sign*risk; exit_i=None; px=None; reason=None
  for k in range(ei,n-1):
   hi=float(d.high.iloc[k]); lo=float(d.low.iloc[k])
   if (lo<=stop if sign==1 else hi>=stop):
    exit_i=k; px=stop; reason="SL"; break
   opposite=(shorts[k] if sign==1 else longs[k])
   if opposite:
    exit_i=k+1; px=float(d.open.iloc[exit_i]); reason="OPPOSITE_SIGNAL"; break
  if exit_i is None:
   exit_i=n-1; px=float(d.close.iloc[-1]); reason="EOD"
  gross=sign*(px-entry)/entry; net=(gross-COST)*100
  rows.append({"symbol":symbol,"side":side,"timeframe":tf,"variant":cfg["name"],
   "signal_time":d.timestamp.iloc[i].isoformat(),"entry_time":d.timestamp.iloc[ei].isoformat(),
   "exit_time":d.timestamp.iloc[exit_i].isoformat(),"entry":entry,"exit":px,
   "exit_reason":reason,"net_return_pct":net})
  i=exit_i+1
 return rows
def metrics(rows):
 if not rows:return {"trades":0}
 d=pd.DataFrame(rows); c=d[d.exit_reason!="EOD"]; p=c.net_return_pct
 win=p[p>0]; loss=p[p<0]; gp=float(win.sum()); gl=abs(float(loss.sum()))
 eq=p.reset_index(drop=True).cumsum(); dd=float((eq.cummax()-eq).max()) if len(eq) else 0
 return {"trades":len(d),"closed":len(c),"eod":int((d.exit_reason=="EOD").sum()),
 "win_rate_pct":round(float((p>0).mean()*100),2) if len(p) else 0,
 "net_sum_pct":round(float(p.sum()),3),"profit_factor":round(gp/gl,3) if gl else None,
 "max_drawdown_points":round(dd,3)}
def main():
 universe=json.loads((DATA/"universe_current.json").read_text()); allrows=[]; summary={}
 for side,tf,mins in [("SHORT","15m",15),("LONG","45m",45)]:
  for cfg in CONFIGS:
   rows=[]
   for item in universe:
    path=DATA/f'{item["file_symbol"]}_15m.csv'
    if not path.exists():continue
    raw=pd.read_csv(path); raw["timestamp"]=pd.to_datetime(raw.timestamp,utc=True)
    if len(raw)<500:continue
    d=indicators(raw,tf); regime=make_regime(raw)
    rows.extend(sim(d,regime,item["symbol"],side,tf,cfg))
   key=f"{side}_{tf}_{cfg['name']}"; summary[key]=metrics(rows); allrows.extend(rows)
   print(key,json.dumps(summary[key]),flush=True)
 d=pd.DataFrame(allrows); d.to_csv(OUT/"regime_trades.csv",index=False)
 monthly=[]
 if not d.empty:
  d["month"]=pd.to_datetime(d.exit_time,utc=True).dt.strftime("%Y-%m")
  for (s,tf,v,m),g in d.groupby(["side","timeframe","variant","month"]):
   monthly.append({"side":s,"timeframe":tf,"variant":v,"month":m,**metrics(g.to_dict("records"))})
 pd.DataFrame(monthly).to_csv(OUT/"regime_monthly.csv",index=False)
 settings={"history_days":180,"universe":"same dynamic top-volume Kraken Futures perpetual universe plus BTC",
 "timeframes":{"SHORT":"15m","LONG":"45m"},"signal":"strict simultaneous Supertrend+HalfTrend direction flip; next candle open",
 "supertrend":{"atr":10,"multiplier":3.0},"halftrend_amplitude":2,
 "regime":"fully closed 1h candles only; EMA50 side or EMA50/EMA200 alignment",
 "stop_atr":[1.5,2.0],"exit":"ATR stop or opposite strict signal; no fixed target",
 "cost_round_trip_pct":COST*100,"btc_alignment_filter":"none",
 "caveats":["Current top-volume universe selection bias remains.","No funding, liquidation, position sizing, or portfolio constraints.",
 "Returns are unleveraged per-trade returns summed, not compounded account returns.",
 "HalfTrend parity with a canonical TradingView script is not independently verified."]}
 (OUT/"regime_summary.json").write_text(json.dumps({"settings":settings,"results":summary},indent=2))
 print("OUTPUT_READY",flush=True)
if __name__=="__main__":main()

# Workflow trigger refresh: run dedicated 1h EMA regime validation.
