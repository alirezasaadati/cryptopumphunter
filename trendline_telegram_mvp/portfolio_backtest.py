#!/usr/bin/env python3
"""Portfolio backtest for the trendline Telegram MVP, Binance USD-M USDT perpetuals."""
import argparse, csv, json, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta
from pathlib import Path
from trendline_bot import Candle, make_signal, BASE, INTERVAL

def get_json(url):
    req=urllib.request.Request(url, headers={"User-Agent":"trendline-portfolio-backtest/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r: return json.loads(r.read())

def symbols():
    info=get_json(BASE+"/fapi/v1/exchangeInfo")
    return [s["symbol"] for s in info["symbols"] if s.get("status")=="TRADING" and s.get("contractType")=="PERPETUAL" and s.get("quoteAsset")=="USDT"]

def candles_for(symbol, start_ms, end_ms):
    rows=[]; cursor=start_ms
    while cursor < end_ms:
        q=urllib.parse.urlencode({"symbol":symbol,"interval":INTERVAL,"startTime":cursor,"endTime":end_ms,"limit":1500})
        batch=get_json(BASE+"/fapi/v1/klines?"+q)
        if not batch: break
        rows.extend(batch)
        nxt=int(batch[-1][0])+900000
        if nxt<=cursor: break
        cursor=nxt
        if len(batch)<1500: break
        time.sleep(0.08)
    # Remove currently forming candle and duplicate timestamps.
    out=[]; seen=set(); now=int(time.time()*1000)
    for r in rows:
        ot=int(r[0]); ct=int(r[6])
        if ot in seen or ct>=now: continue
        seen.add(ot)
        out.append(Candle(ot,float(r[1]),float(r[2]),float(r[3]),float(r[4]),float(r[5]),ct))
    return sorted(out,key=lambda c:c.open_time)

def run_symbol(symbol, start_ms, fetch_start_ms, end_ms):
    cs=candles_for(symbol,fetch_start_ms,end_ms)
    if len(cs)<60: return []
    out=[]
    for i,c in enumerate(cs):
        if c.open_time < start_ms or i < 40: continue
        sig=make_signal(cs,symbol,i)
        if not sig: continue
        outcome="OPEN"; exit_time=""; exit_price=None
        horizon= sig.candle_time + 48*60*60*1000
        for f in cs[i+1:]:
            if f.open_time > horizon: break
            if sig.side=="LONG":
                sl=f.low<=sig.stop; tp=f.high>=sig.target
            else:
                sl=f.high>=sig.stop; tp=f.low<=sig.target
            if sl: outcome="SL"; exit_price=sig.stop; exit_time=f.close_time; break
            if tp: outcome="TP"; exit_price=sig.target; exit_time=f.close_time; break
        ret=""
        if exit_price is not None:
            gross=(exit_price/sig.entry-1) if sig.side=="LONG" else (sig.entry/exit_price-1)
            ret=round((gross-0.0008)*100,4)
        out.append({"symbol":symbol,"side":sig.side,
          "signal_time_utc":datetime.fromtimestamp(sig.candle_time/1000,tz=timezone.utc).isoformat(),
          "entry":sig.entry,"stop":sig.stop,"target":sig.target,"outcome":outcome,
          "exit_time_ms":exit_time,"net_return_unlevered_pct":ret})
    return out

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--days",type=int,default=30)
    p.add_argument("--workers",type=int,default=4)
    p.add_argument("--output",default="trendline_portfolio_30d.csv")
    a=p.parse_args()
    now=int(time.time()*1000); start=now-a.days*86400000
    fetch_start=start-2*86400000 # warm-up candles for pivots
    end=now
    syms=symbols()
    all_rows=[]; errors=[]
    with ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs={ex.submit(run_symbol,s,start,fetch_start,end):s for s in syms}
        for fut in as_completed(futs):
            sym=futs[fut]
            try: all_rows.extend(fut.result())
            except Exception as e: errors.append({"symbol":sym,"error":str(e)})
    all_rows.sort(key=lambda r:r["signal_time_utc"])
    path=Path(a.output); path.parent.mkdir(parents=True,exist_ok=True)
    fields=["symbol","side","signal_time_utc","entry","stop","target","outcome","exit_time_ms","net_return_unlevered_pct"]
    with path.open("w",newline="") as f:
        w=csv.DictWriter(f,fieldnames=fields); w.writeheader(); w.writerows(all_rows)
    closed=[r for r in all_rows if r["outcome"] in ("TP","SL")]
    wins=sum(r["outcome"]=="TP" for r in closed); losses=len(closed)-wins
    summary={"days":a.days,"symbols_scanned":len(syms),"symbols_with_errors":len(errors),
      "signals":len(all_rows),"tp":wins,"sl":losses,"open_or_unresolved":len(all_rows)-len(closed),
      "tp_rate_of_decisive":round(100*wins/len(closed),2) if closed else None,
      "avg_net_return_unlevered_pct":round(sum(float(r["net_return_unlevered_pct"]) for r in closed)/len(closed),4) if closed else None,
      "long_signals":sum(r["side"]=="LONG" for r in all_rows),"short_signals":sum(r["side"]=="SHORT" for r in all_rows),
      "assumptions":"15m closed candles; same mechanical trendline rules as MVP; entry at signal close; 48h max holding; SL-first if TP and SL occur in same candle; 0.04% fee per side; no slippage/funding/leverage/position sizing."}
    Path("trendline_portfolio_summary.json").write_text(json.dumps(summary,indent=2))
    Path("trendline_portfolio_errors.csv").write_text("symbol,error\n"+"".join(f'{e["symbol"]},{json.dumps(e["error"])}\n' for e in errors))
    print(json.dumps(summary,indent=2))
if __name__=="__main__": main()
