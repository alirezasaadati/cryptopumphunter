#!/usr/bin/env python3
"""Download 180d of 15m Kraken Futures candles for top-volume crypto perpetuals."""
import argparse, time
from pathlib import Path
import pandas as pd
import requests
BASE="https://futures.kraken.com"
EXCLUDED={"XAU","XAG","WTI","BRN","BRENT","NG","OIL","GAS"}
def get(url,params=None):
 r=requests.get(url,params=params,timeout=30,headers={"Accept":"application/json"}); r.raise_for_status()
 o=r.json()
 if o.get("result")=="error": raise RuntimeError(o)
 return o
def universe(top):
 ts=get(BASE+"/derivatives/api/v3/tickers").get("tickers",[])
 valid=[]
 for t in ts:
  sym=str(t.get("symbol","")).upper(); pair=str(t.get("pair",""))
  base=pair.split(":")[0].strip().upper() if ":" in pair else ""
  if t.get("tag")=="perpetual" and sym.startswith("PF_") and base and base not in EXCLUDED and not base.endswith("X") and not t.get("suspended",False) and t.get("volumeQuote") is not None:
   valid.append(t)
 valid.sort(key=lambda x:float(x.get("volumeQuote",0) or 0),reverse=True)
 btc=next((x for x in valid if x["symbol"].upper()=="PF_XBTUSD"),None)
 if btc is None: raise RuntimeError("PF_XBTUSD missing")
 return [btc]+[x for x in valid if x["symbol"].upper()!="PF_XBTUSD"][:top]
def candles(sym,start,end):
 step=900; cursor=start; seen=set(); rows=[]
 while cursor<end:
  if cursor in seen: raise RuntimeError(f"pagination stalled {sym} {cursor}")
  seen.add(cursor)
  o=get(f"{BASE}/api/charts/v1/trade/{sym}/15m",{"from":cursor,"to":end})
  batch=o.get("candles",[])
  if not batch: break
  page=[]
  for c in batch:
   ms=c.get("time")
   if ms is None: continue
   ts=int(ms)//1000
   if start<=ts<=end:
    page.append({"timestamp":pd.to_datetime(int(ms),unit="ms",utc=True),"open":float(c["open"]),"high":float(c["high"]),"low":float(c["low"]),"close":float(c["close"]),"volume":float(c.get("volume",0) or 0)})
  rows.extend(page)
  last=max((int(x["timestamp"].timestamp()) for x in page),default=None)
  if last is None or last>=end-step: break
  nxt=last+step
  if nxt<=cursor: raise RuntimeError("pagination did not advance")
  cursor=nxt; time.sleep(.12)
  if len(batch)<2000 and not o.get("more_candles",False): break
 if not rows: return pd.DataFrame(columns=["timestamp","open","high","low","close","volume"])
 return pd.DataFrame(rows).drop_duplicates("timestamp").sort_values("timestamp").reset_index(drop=True)
def main():
 p=argparse.ArgumentParser(); p.add_argument("--top",type=int,default=15); p.add_argument("--days",type=int,default=180); p.add_argument("--out",default="optimization_data"); a=p.parse_args()
 root=Path(a.out); root.mkdir(parents=True,exist_ok=True)
 end=int(time.time()); start=end-a.days*86400; selected=universe(a.top); meta=[]
 for t in selected:
  sym=t["symbol"].upper(); name="BTC" if sym=="PF_XBTUSD" else sym
  meta.append({"symbol":sym,"file_symbol":name,"pair":t.get("pair"),"volumeQuote24h":t.get("volumeQuote")})
 (root/"universe_current.json").write_text(pd.Series(meta).to_json(orient="values",indent=2))
 print("UNIVERSE",",".join(x["symbol"] for x in meta),flush=True)
 for item in meta:
  df=candles(item["symbol"],start,end); path=root/f'{item["file_symbol"]}_15m.csv'; df.to_csv(path,index=False)
  coverage=(df.timestamp.iloc[-1]-df.timestamp.iloc[0]).total_seconds()/86400 if len(df)>1 else 0
  expected=a.days*96
  print(f'{item["symbol"]}: {len(df)}/{expected} candles ({coverage:.1f}d)',flush=True)
  if len(df)<expected*.88: raise RuntimeError(f'incomplete 15m history {item["symbol"]}')
  time.sleep(.1)
 print("DOWNLOAD_COMPLETE",flush=True)
if __name__=="__main__": main()
