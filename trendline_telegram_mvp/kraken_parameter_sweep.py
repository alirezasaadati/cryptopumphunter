#!/usr/bin/env python3
"""Kraken 30d walk-forward parameter sweep for the existing trendline breakout."""
import csv, json, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from datetime import datetime, timezone
from trendline_bot import Candle, Signal, pivot_indices, line_at
from kraken_portfolio_backtest import symbols, candles_for, FEE_PER_SIDE

DAYS = 30
WARMUP_MS = 2 * 86400000
BAR_MS = 15 * 60 * 1000
START = int(time.time() * 1000) - DAYS * 86400000
END = int(time.time() * 1000)

def ema(values, period=200):
    alpha = 2 / (period + 1)
    out = []
    for i, v in enumerate(values):
        out.append(v if i == 0 else alpha * v + (1-alpha) * out[-1])
    return out

def make_sig(cs, symbol, i, buffer, rr, trend_filter):
    if i < 40: return None
    c = cs[i]
    highs = pivot_indices(cs, "high", i)
    lows = pivot_indices(cs, "low", i)
    e = ema([x.close for x in cs[:i+1]])[-1] if trend_filter else None
    if len(highs) >= 2:
        a,b = highs[-2],highs[-1]
        if b>a and cs[b].high<cs[a].high:
            line=line_at(a,cs[a].high,b,cs[b].high,i)
            prev=line_at(a,cs[a].high,b,cs[b].high,i-1)
            if c.close>line*(1+buffer) and cs[i-1].close<=prev*(1+buffer) and (not trend_filter or c.close>e):
                stops=[j for j in lows if j<i]
                if stops:
                    stop=cs[stops[-1]].low; risk=c.close-stop
                    if 0<risk/c.close<0.08:
                        return Signal(symbol,"LONG",c.close_time,c.close,stop,c.close+rr*risk,line,"breakout")
    if len(lows)>=2:
        a,b=lows[-2],lows[-1]
        if b>a and cs[b].low>cs[a].low:
            line=line_at(a,cs[a].low,b,cs[b].low,i)
            prev=line_at(a,cs[a].low,b,cs[b].low,i-1)
            if c.close<line*(1-buffer) and cs[i-1].close>=prev*(1-buffer) and (not trend_filter or c.close<e):
                stops=[j for j in highs if j<i]
                if stops:
                    stop=cs[stops[-1]].high; risk=stop-c.close
                    if 0<risk/c.close<0.08:
                        return Signal(symbol,"SHORT",c.close_time,c.close,stop,c.close-rr*risk,line,"breakdown")
    return None

def eval_sig(cs, i, sig):
    horizon=sig.candle_time+48*3600000
    for f in cs[i+1:]:
        if f.open_time>horizon: break
        if sig.side=="LONG":
            sl=f.low<=sig.stop; tp=f.high>=sig.target
        else:
            sl=f.high>=sig.stop; tp=f.low<=sig.target
        if sl: return "SL", ((sig.stop/sig.entry-1) if sig.side=="LONG" else (sig.entry/sig.stop-1))-2*FEE_PER_SIDE
        if tp: return "TP", ((sig.target/sig.entry-1) if sig.side=="LONG" else (sig.entry/sig.target-1))-2*FEE_PER_SIDE
    return "OPEN", None

def main():
    syms=symbols()
    print(f"Downloading 30d + warmup candles for {len(syms)} Kraken perpetuals", flush=True)
    data={}; errors=[]
    with ThreadPoolExecutor(max_workers=12) as pool:
        fs={pool.submit(candles_for,s,START-WARMUP_MS,END):s for s in syms}
        for f in as_completed(fs):
            s=fs[f]
            try: data[s]=f.result()
            except Exception as ex: errors.append({"symbol":s,"error":str(ex)})
            print(f"Downloaded {len(data)+len(errors)}/{len(syms)}",flush=True)
    configs=[(b,r,t) for b in (0.002,0.003,0.005) for r in (1.5,2.0,2.5,3.0) for t in (False,True)]
    rows=[]
    for n,(buf,rr,trend) in enumerate(configs,1):
        outcomes={"train":[],"test":[]}
        for s,cs in data.items():
            for i,c in enumerate(cs):
                if c.open_time<START or i<200: continue
                sig=make_sig(cs,s,i,buf,rr,trend)
                if not sig: continue
                label,ret=eval_sig(cs,i,sig)
                split="train" if c.open_time<START+20*86400000 else "test"
                outcomes[split].append((label,ret,sig.side))
        for split,vals in outcomes.items():
            closed=[x for x in vals if x[0] in ("TP","SL")]
            wins=sum(x[0]=="TP" for x in closed)
            avg=(sum(x[1] for x in closed)/len(closed)*100) if closed else None
            rows.append({"buffer_pct":buf*100,"reward_risk":rr,"ema200_filter":trend,"period":split,
                "signals":len(vals),"closed":len(closed),"tp":wins,"sl":len(closed)-wins,
                "win_rate_pct":round(wins/len(closed)*100,2) if closed else None,
                "avg_net_return_pct":round(avg,4) if avg is not None else None})
        print(f"Evaluated config {n}/{len(configs)}",flush=True)
    rows.sort(key=lambda x:(x["period"],x["avg_net_return_pct"] if x["avg_net_return_pct"] is not None else -999),reverse=True)
    with open("kraken_parameter_sweep.csv","w",newline="") as f:
        w=csv.DictWriter(f,fieldnames=list(rows[0])); w.writeheader(); w.writerows(rows)
    summary={"exchange":"Kraken Futures","days":30,"symbols_downloaded":len(data),"download_errors":errors,
        "split":"first 20 days train, last 10 days out-of-sample test",
        "ranking":"Use test period avg_net_return_pct; exploratory grid, not proof of future profitability",
        "results":rows}
    Path("kraken_parameter_sweep.json").write_text(json.dumps(summary,indent=2))
    print(json.dumps(summary,indent=2),flush=True)

if __name__=="__main__": main()

# Trigger walk-forward optimization workflow.
