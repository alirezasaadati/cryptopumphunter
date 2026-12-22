#!/usr/bin/env python3
"""Kraken 90-day 4H backtest, based on the user's Pine strategy settings."""
from __future__ import annotations
import json, os, sys, time
from datetime import datetime, timezone
from pathlib import Path
import ccxt
import numpy as np
import pandas as pd

OUT=Path("artifacts"); OUT.mkdir(exist_ok=True)
DAYS=int(os.getenv("BACKTEST_DAYS","90"))
CAP=float(os.getenv("START_CAPITAL_PER_SYMBOL","1000"))
RISK=0.01; LEV=2.0; FEE=0.0005; SLIP_TICKS=5
ATR_N=14; ENTRY_N=50; EXIT_N=20; SMA_N=200; RS_N=30
MS4=4*60*60*1000; DAY=24*60*60*1000
EXCLUDED={"USDT","USDC","DAI","TUSD","USDP","PYUSD","EURC","EUR","GBP","USDG","FDUSD","USDE","USDS","USDD","UST","USTC","FRAX","LUSD","GUSD","BUSD"}

def nowms(): return int(datetime.now(timezone.utc).timestamp()*1000)

def fetch_all(ex,symbol,tf,since,until):
    step=MS4 if tf=="4h" else DAY
    out=[]; cursor=since
    while cursor<until:
        batch=ex.fetch_ohlcv(symbol,tf,since=cursor,limit=720)
        if not batch: break
        out.extend(batch); nxt=batch[-1][0]+step
        if nxt<=cursor: break
        cursor=nxt
        time.sleep(ex.rateLimit/1000)
        if len(batch)<2: break
    if not out: return pd.DataFrame(columns=["open","high","low","close","volume"])
    d=pd.DataFrame(out,columns=["ts","open","high","low","close","volume"])
    d=d.drop_duplicates("ts").sort_values("ts").set_index("ts")
    d=d[d.index+step<=nowms()]
    return d[(d.index>=since)&(d.index<until)].astype(float)

def universe(ex, test_start):
    # Rank by trailing 30-day dollar turnover using only candles closed before test start.
    markets=ex.load_markets(); arr=[]; since=test_start-30*DAY
    eligible=[(s,m) for s,m in markets.items() if m.get("active",True) and m.get("spot",False)
      and m.get("quote")=="USD" and m.get("base") not in EXCLUDED]
    print(f"Historical liquidity screen: {len(eligible)} eligible USD spot markets")
    for n,(sym,m) in enumerate(eligible,1):
        try:
            d=fetch_all(ex,sym,"4h",since,test_start)
            if len(d)<150: continue
            dollar_volume=float((d.volume*d.close).sum())
            if np.isfinite(dollar_volume) and dollar_volume>0: arr.append((sym,dollar_volume))
        except Exception as e: print(f"Liquidity screen skip {sym}: {type(e).__name__}: {e}")
        if n%25==0: print(f"Liquidity screen progress: {n}/{len(eligible)}")
        time.sleep(ex.rateLimit/1000)
    arr.sort(key=lambda z:z[1],reverse=True)
    if len(arr)<10: raise RuntimeError(f"Only {len(arr)} eligible pairs with 30d history; need 10")
    print("Top historical-liquidity candidates: " + ", ".join(f"{a} ({b:,.0f} USD)" for a,b in arr[:15]))
    return arr

def dfeatures(d):
    x=d.copy()
    x["sma200"]=x.close.rolling(SMA_N,min_periods=SMA_N).mean()
    x["ret30"]=x.close/x.close.shift(RS_N)-1
    x["available_at"]=x.index+DAY
    return x[["available_at","close","sma200","ret30"]].dropna().sort_values("available_at")

def features(h4,d,bd):
    x=h4.copy()
    x["entry_hi"]=x.high.rolling(ENTRY_N,min_periods=ENTRY_N).max().shift(1)
    x["entry_lo"]=x.low.rolling(ENTRY_N,min_periods=ENTRY_N).min().shift(1)
    x["exit_lo"]=x.low.rolling(EXIT_N,min_periods=EXIT_N).min().shift(1)
    x["exit_hi"]=x.high.rolling(EXIT_N,min_periods=EXIT_N).max().shift(1)
    pc=x.close.shift(1)
    tr=pd.concat([x.high-x.low,(x.high-pc).abs(),(x.low-pc).abs()],axis=1).max(axis=1)
    x["atr"]=tr.ewm(alpha=1/ATR_N,adjust=False,min_periods=ATR_N).mean()
    a=d.rename(columns={"close":"d_close","sma200":"d_sma","ret30":"d_ret"})
    x=pd.merge_asof(x.reset_index().sort_values("ts"),a.sort_values("available_at"),
                    left_on="ts",right_on="available_at",direction="backward")
    b=bd.rename(columns={"close":"btc_close","sma200":"btc_sma","ret30":"btc_ret"})
    x=pd.merge_asof(x.sort_values("ts"),b.sort_values("available_at"),
                    left_on="ts",right_on="available_at",direction="backward",suffixes=("","_btc"))
    x=x.set_index("ts")
    x["long_ok"]=(x.d_close>x.d_sma)&(x.btc_close>x.btc_sma)&(x.d_ret>x.btc_ret)
    x["short_ok"]=(x.d_close<x.d_sma)&(x.btc_close<x.btc_sma)&(x.d_ret<x.btc_ret)
    return x

def tick_size(ex,s):
    p=ex.market(s).get("precision",{}).get("price")
    if isinstance(p,int): return 10.0**(-p)
    if isinstance(p,float) and p>0: return p
    return 1e-8

def close_trade(p,ts,px,why):
    gross=(px-p["entry"])*p["qty"] if p["side"]=="long" else (p["entry"]-px)*p["qty"]
    feeout=px*p["qty"]*FEE
    net=gross-p["feein"]-feeout
    riskcash=p["qty"]*abs(p["entry"]-p["stop"])
    return {"symbol":p["symbol"],"side":p["side"],"entry_time":p["entry_time"],"exit_time":int(ts),
            "entry":p["entry"],"exit":px,"qty":p["qty"],"stop":p["stop"],"gross_pnl":gross,
            "fees":p["feein"]+feeout,"net_pnl":net,"r_pct":100*net/riskcash if riskcash else 0,
            "reason":why,"win":net>0}

def backtest(sym,x,tick,start):
    rows=list(x.sort_index().iterrows()); eq=CAP; pos=None; pending=None; pexit=False; trades=[]; curve=[]
    slip=SLIP_TICKS*tick
    for i,(ts,b) in enumerate(rows):
        if ts<start: continue
        o,h,l,c=map(float,(b.open,b.high,b.low,b.close))
        if pos and pexit:
            px=o-slip if pos["side"]=="long" else o+slip
            trades.append(close_trade(pos,ts,px,"donchian20")); eq+=trades[-1]["net_pnl"]; pos=None; pexit=False
        if pos is None and pending:
            side=pending["side"]; ent=o+slip if side=="long" else o-slip
            dist=2*pending["atr"]
            if dist>0 and np.isfinite(dist) and ent>0:
                unit_risk=dist+2*slip+FEE*(ent+max(ent-dist,0.0) if side=="long" else ent+(ent+dist))
                qty=min(eq*RISK/unit_risk,eq*LEV/ent)
                if qty>0 and np.isfinite(qty):
                    pos={"symbol":sym,"side":side,"entry_time":int(ts),"entry":ent,"qty":qty,
                         "stop":ent-dist if side=="long" else ent+dist,"feein":ent*qty*FEE}
            pending=None
        if pos:
            stopped=(l<=pos["stop"]) if pos["side"]=="long" else (h>=pos["stop"])
            if stopped:
                if pos["side"]=="long":
                    raw=min(pos["stop"],o); px=raw-slip
                else:
                    raw=max(pos["stop"],o); px=raw+slip
                trades.append(close_trade(pos,ts,px,"atr2_stop")); eq+=trades[-1]["net_pnl"]; pos=None; pexit=False
        mtm=eq
        if pos:
            gross=(c-pos["entry"])*pos["qty"] if pos["side"]=="long" else (pos["entry"]-c)*pos["qty"]
            mtm += gross-pos["feein"]-(c*pos["qty"]*FEE)
        curve.append((int(ts),float(mtm)))
        if i<len(rows)-1:
            if pos:
                if pos["side"]=="long" and np.isfinite(b.exit_lo) and c<float(b.exit_lo): pexit=True
                elif pos["side"]=="short" and np.isfinite(b.exit_hi) and c>float(b.exit_hi): pexit=True
            elif pending is None:
                keys=["entry_hi","entry_lo","atr","d_close","d_sma","d_ret","btc_close","btc_sma","btc_ret"]
                ready=all(np.isfinite(b.get(k,np.nan)) for k in keys)
                if ready and c>float(b.entry_hi) and bool(b.long_ok): pending={"side":"long","atr":float(b.atr)}
                elif ready and c<float(b.entry_lo) and bool(b.short_ok): pending={"side":"short","atr":float(b.atr)}
    if pos and rows:
        ts,b=rows[-1]; raw=float(b.close)
        px=raw-slip if pos["side"]=="long" else raw+slip
        trades.append(close_trade(pos,ts,px,"end_of_test_mark"))
    return trades, curve

def summary(trades,cols):
    if not trades:return []
    d=pd.DataFrame(trades); out=[]
    for keys,g in d.groupby(cols):
        if not isinstance(keys,tuple):keys=(keys,)
        n=len(g); w=int(g.win.sum()); gp=g.loc[g.net_pnl>0,"net_pnl"].sum(); gl=-g.loc[g.net_pnl<0,"net_pnl"].sum()
        out.append({**dict(zip(cols,keys)),"trades":n,"wins":w,"losses":n-w,
          "win_rate_pct":round(100*w/n,2),"net_pnl_usd":round(float(g.net_pnl.sum()),2),
          "profit_factor":round(float(gp/gl),3) if gl else ("inf" if gp else None),
          "avg_pnl_usd":round(float(g.net_pnl.mean()),2),"avg_r_pct":round(float(g.r_pct.mean()),2)})
    return out

def main():
    ex=ccxt.kraken({"enableRateLimit":True,"timeout":30000})
    now=nowms(); start=now-DAYS*DAY; d_since=now-330*DAY; h_since=start-60*MS4
    uni=universe(ex,start); btc=fetch_all(ex,"BTC/USD","1d",d_since,now)
    if len(btc)<SMA_N+RS_N+5: raise RuntimeError(f"BTC daily warmup insufficient: {len(btc)}")
    bd=dfeatures(btc); alltr=[]; checks=[]; curves=[]
    for sym,vol in uni:
        if len(checks)>=10: break
        print(f"Checking {sym} daily warmup...")
        d=fetch_all(ex,sym,"1d",d_since,now)
        if len(d)<SMA_N+RS_N+5:
            print(f"SKIP {sym}: daily history too short ({len(d)} candles; need {SMA_N+RS_N+5})"); continue
        print(f"Fetching {sym} 4h history...")
        h=fetch_all(ex,sym,"4h",h_since,now)
        if len(h)<ENTRY_N+ATR_N+10:
            print(f"SKIP {sym}: insufficient 4h history ({len(h)} candles)"); continue
        fx=features(h,dfeatures(d),bd); tr,curve=backtest(sym,fx,tick_size(ex,sym),start); alltr+=tr
        curves.append(pd.Series(dict(curve),name=sym))
        checks.append({"symbol":sym,"historical_30d_dollar_volume_usd":round(vol,2),"h4_candles":len(h),
          "daily_candles":len(d),"trades":len(tr),
          "first_4h_utc":datetime.fromtimestamp(h.index[0]/1000,timezone.utc).isoformat(),
          "last_4h_utc":datetime.fromtimestamp(h.index[-1]/1000,timezone.utc).isoformat()})
    if len(checks)!=10: raise RuntimeError(f"Only {len(checks)}/10 symbols had enough history; refusing partial report")
    td=pd.DataFrame(alltr)
    if not td.empty:
        td["entry_time_utc"]=pd.to_datetime(td.entry_time,unit="ms",utc=True)
        td["exit_time_utc"]=pd.to_datetime(td.exit_time,unit="ms",utc=True)
        td=td.sort_values("entry_time")
    else: td=pd.DataFrame(columns=["symbol","side","entry_time","exit_time","net_pnl"])
    td.to_csv(OUT/"kraken_trades_90d.csv",index=False)
    ss=summary(alltr,["side"]); sy=summary(alltr,["symbol"])
    pd.DataFrame(ss).to_csv(OUT/"kraken_side_summary_90d.csv",index=False)
    pd.DataFrame(sy).to_csv(OUT/"kraken_symbol_summary_90d.csv",index=False)
    if curves:
        mtm=pd.concat(curves,axis=1).sort_index().ffill().fillna(CAP).sum(axis=1)
        dd=float((mtm/mtm.cummax()-1).min()*100)
    else: dd=0.0
    report={"exchange":"Kraken public spot OHLCV","test_days":DAYS,
      "test_start_utc":datetime.fromtimestamp(start/1000,timezone.utc).isoformat(),
      "generated_at_utc":datetime.now(timezone.utc).isoformat(),"symbols_tested":len(checks),
      "universe":"Top 10 active USD spot pairs by trailing 30-day dollar turnover ending before test start; stablecoin/fiat bases excluded",
      "rules":{"timeframe":"4h","entry":"50-bar Donchian breakout; prior bars only; next-bar open fill",
       "exit":"20-bar opposite Donchian close signal; next-bar open fill",
       "stop":"fixed 2x ATR(14) from signal bar, anchored to actual entry fill",
       "filters":"previous fully closed daily SMA200 trend, BTC daily SMA200 trend, 30-day relative strength vs BTC",
       "risk_per_trade_pct":1,"max_leverage":2,"fee_per_side_pct":0.05,"slippage_ticks_per_side":5},
      "portfolio_model":"10 independent $1,000 symbol sleeves; total starting capital $10,000",
      "max_mark_to_market_drawdown_pct":round(dd,2),"side_summary":ss,"symbol_summary":sy,"data_checks":checks,
      "shorts_note":"Shorts are simulated from spot OHLCV; this does not model Kraken derivatives funding, liquidation, or execution."}
    (OUT/"kraken_backtest_report_90d.json").write_text(json.dumps(report,indent=2,default=str))
    lines=["# Kraken 90-day 4H strategy backtest","",
      f"- Test start UTC: {report['test_start_utc']}",f"- Generated UTC: {report['generated_at_utc']}",
      f"- Symbols: {len(checks)} / 10",f"- Trades: {len(alltr)}",
      f"- Mark-to-market max drawdown: {dd:.2f}%",
      "- Data: Kraken spot OHLCV; shorts simulated, not exchange derivatives executions.",
      "- Portfolio: independent $1,000 sleeve per symbol; aggregate starting capital $10,000.","- Drawdown includes 4h mark-to-market open-position PnL.","",
      "## Long / short results","","| Side | Trades | Win rate | Net PnL USD | Profit factor | Avg R % |",
      "|---|---:|---:|---:|---:|---:|"]
    for r in ss: lines.append(f"| {r['side']} | {r['trades']} | {r['win_rate_pct']:.2f}% | {r['net_pnl_usd']:.2f} | {r['profit_factor']} | {r['avg_r_pct']:.2f} |")
    lines+=["","## Per-symbol results","","| Symbol | Trades | Win rate | Net PnL USD | Profit factor |","|---|---:|---:|---:|---:|"]
    for r in sy: lines.append(f"| {r['symbol']} | {r['trades']} | {r['win_rate_pct']:.2f}% | {r['net_pnl_usd']:.2f} | {r['profit_factor']} |")
    lines+=["","## Data coverage","","| Symbol | 4H bars | Daily bars | Trades |","|---|---:|---:|---:|"]
    for r in checks: lines.append(f"| {r['symbol']} | {r['h4_candles']} | {r['daily_candles']} | {r['trades']} |")
    (OUT/"kraken_backtest_report_90d.md").write_text("\n".join(lines)+"\n")
    print((OUT/"kraken_backtest_report_90d.md").read_text())

if __name__=="__main__":
    try: main()
    except Exception as e:
        print(f"BACKTEST_FAILED: {type(e).__name__}: {e}",file=sys.stderr); raise
