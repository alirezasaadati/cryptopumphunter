import concurrent.futures as cf
import io, json, time, zipfile
from pathlib import Path
from datetime import datetime, timezone
import requests
import pandas as pd
import numpy as np

ROOT=Path("research/alpha-trade-zone-binance")
OUT=Path("output/alpha_trade_zone")
OUT.mkdir(parents=True,exist_ok=True)
BASE="https://data.binance.vision"
S=requests.Session()
S.headers.update({"User-Agent":"ATZ-Universe-Research/1.0"})
signals=pd.read_csv(ROOT/"signals.csv")
signals["signal_time_utc"]=pd.to_datetime(signals["signal_time_utc"],utc=True)
start=signals.signal_time_utc.min().floor("D")
end=signals.signal_time_utc.max().ceil("D")
month=start.strftime("%Y-%m")
days=sorted(set([start.strftime("%Y-%m-%d"),end.strftime("%Y-%m-%d")]))
# Current exchangeInfo is the only public symbol metadata endpoint; this is a survivorship-biased proxy for the historical universe.
symbols=[]
try:
    info=S.get("https://fapi.binance.com/fapi/v1/exchangeInfo",timeout=20)
    info.raise_for_status()
    for x in info.json().get("symbols",[]):
        if x.get("status")=="TRADING" and x.get("contractType")=="PERPETUAL" and x.get("quoteAsset")=="USDT":
            onboard=pd.to_datetime(x.get("onboardDate",0),unit="ms",utc=True)
            if onboard <= signals.signal_time_utc.max():
                symbols.append(x["symbol"])
    universe_source="Binance exchangeInfo current active contracts"
except Exception as e:
    # GitHub-hosted runners may receive HTTP 451 from Binance API endpoints.
    # Fall back to the public Binance Vision S3 directory, which includes historical/delisted symbols too.
    print(f"exchangeInfo unavailable ({e}); falling back to Binance Vision archive listing",flush=True)
    listing=S.get(f"{BASE}/?delimiter=%2F&prefix=data%2Ffutures%2Fum%2Fmonthly%2Fklines%2F",timeout=30)
    listing.raise_for_status()
    import xml.etree.ElementTree as ET
    root=ET.fromstring(listing.content)
    ns={"s3":"http://s3.amazonaws.com/doc/2006-03-01/"}
    for node in root.findall(".//s3:CommonPrefixes/s3:Prefix",ns):
        parts=node.text.strip("/").split("/")
        if len(parts)>=6:
            sym=parts[-1]
            if sym.endswith("USDT"): symbols.append(sym)
    universe_source="Binance Vision monthly archive directory (includes delisted contracts)"
symbols=sorted(set(symbols))
print(f"USDT perpetual archive universe: {len(symbols)} symbols; source={universe_source}",flush=True)

def parse_csv(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        names=[n for n in z.namelist() if n.endswith(".csv")]
        if not names: return pd.DataFrame()
        d=pd.read_csv(io.BytesIO(z.read(names[0])),header=None)
    if d.empty or d.shape[1]<6:return pd.DataFrame()
    d=d.iloc[:,:12]
    d.columns=["open_time","open","high","low","close","volume","close_time","quote_volume","trades","taker_base","taker_quote","ignore"][:d.shape[1]]
    for c in ["open_time","close_time"]: d[c]=pd.to_numeric(d[c],errors="coerce")
    for c in ["open","high","low","close","volume","quote_volume"]: 
        if c in d: d[c]=pd.to_numeric(d[c],errors="coerce")
    d=d.dropna(subset=["open_time","close"]).copy()
    d["time"]=pd.to_datetime(d.open_time,unit="ms",utc=True)
    return d

def fetch_one(sym):
    frames=[]
    urls=[f"{BASE}/data/futures/um/monthly/klines/{sym}/1h/{sym}-1h-{month}.zip"]
    # add daily archive for any date outside monthly coverage (e.g. Dec 1)
    for day in days:
        if day[:7]!=month:
            urls.append(f"{BASE}/data/futures/um/daily/klines/{sym}/1h/{sym}-1h-{day}.zip")
    for url in urls:
        try:
            r=S.get(url,timeout=(8,25))
            if r.status_code==404: continue
            r.raise_for_status()
            d=parse_csv(r.content)
            if not d.empty: frames.append(d)
        except Exception as e:
            return sym,None,str(e)[:160]
    if not frames:return sym,None,"no_archive"
    d=pd.concat(frames,ignore_index=True).drop_duplicates("open_time").sort_values("open_time")
    d=d[(d.time>=start-pd.Timedelta(hours=30))&(d.time<=end+pd.Timedelta(hours=2))]
    return sym,d,None

data={}
errors=[]
with cf.ThreadPoolExecutor(max_workers=16) as ex:
    futs={ex.submit(fetch_one,s):s for s in symbols}
    for i,f in enumerate(cf.as_completed(futs),1):
        sym,d,e=f.result()
        if d is not None and len(d)>=25: data[sym]=d
        else: errors.append({"symbol":sym,"error":e or "insufficient"})
        if i%50==0: print(f"Fetched {i}/{len(symbols)}; usable={len(data)}",flush=True)
print(f"Usable symbols with hourly candles: {len(data)}; unavailable: {len(errors)}",flush=True)
if "BTCUSDT" not in data: raise RuntimeError("BTCUSDT hourly candles unavailable")

def features_at(d,t):
    # Only use fully closed hourly candles before the signal timestamp.
    h=d[d.close_time < int(t.timestamp()*1000)].tail(30)
    if len(h)<25:return None
    c=h.close.astype(float); v=h.quote_volume.astype(float) if "quote_volume" in h else h.volume.astype(float)
    last=c.iloc[-1]
    if not np.isfinite(last) or last<=0:return None
    ret1=(c.iloc[-1]/c.iloc[-2]-1)*100
    ret4=(c.iloc[-1]/c.iloc[-5]-1)*100
    ret24=(c.iloc[-1]/c.iloc[-25]-1)*100
    hi=h.high.tail(24).max(); lo=h.low.tail(24).min()
    volratio=(v.iloc[-1]/v.iloc[-24:].mean()) if v.iloc[-24:].mean()>0 else np.nan
    return {"ret1h_pct":ret1,"ret4h_pct":ret4,"ret24h_pct":ret24,
            "range24h_pct":(hi/lo-1)*100,"volume_last_hour_vs_avg24":volratio,
            "distance_to_24h_high_pct":(hi/last-1)*100,
            "distance_to_24h_low_pct":(last/lo-1)*100,
            "breakout_24h":bool(last>=hi*0.999)}

rows=[]
for _,sig in signals.iterrows():
    t=sig.signal_time_utc
    snap=[]
    for sym,d in data.items():
        f=features_at(d,t)
        if f is not None:
            f.update({"symbol":sym,"signal_id":int(sig.signal_id),"signal_time_utc":t.isoformat()})
            snap.append(f)
    if not snap: continue
    cross=pd.DataFrame(snap)
    btc=cross.loc[cross.symbol=="BTCUSDT","ret24h_pct"]
    btc_ret=float(btc.iloc[0]) if len(btc) else np.nan
    cross["relative_strength_vs_btc_24h_pct"]=cross.ret24h_pct-btc_ret
    side_sign=1 if str(sig.side).upper()=="LONG" else -1
    cross["directional_ret1h_pct"]=cross.ret1h_pct*side_sign
    cross["directional_ret4h_pct"]=cross.ret4h_pct*side_sign
    cross["directional_ret24h_pct"]=cross.ret24h_pct*side_sign
    selected=cross[cross.symbol==str(sig.symbol)+"USDT"].copy()
    if selected.empty: 
        print(f"Selected symbol missing snapshot: {sig.symbol} {t}",flush=True); continue
    selected=selected.iloc[0].to_dict()
    selected["side"]=sig.side
    selected["universe_size"]=len(cross)
    # Percentile rank: 1.0 means strongest within the contemporaneous proxy universe.
    for col in ["directional_ret1h_pct","directional_ret4h_pct","directional_ret24h_pct",
                "volume_last_hour_vs_avg24","range24h_pct","relative_strength_vs_btc_24h_pct"]:
        selected[col+"_pct_rank"]=float(cross[col].rank(pct=True).loc[cross.symbol==str(sig.symbol)+"USDT"].iloc[0])
    rows.append(selected)

out=pd.DataFrame(rows)
out.to_csv(OUT/"universe_signal_ranks.csv",index=False)
# Full cross-section not stored to keep artifact compact; aggregate comparison is grouped by selected signal.
metrics=["directional_ret1h_pct","directional_ret4h_pct","directional_ret24h_pct",
         "volume_last_hour_vs_avg24","range24h_pct","relative_strength_vs_btc_24h_pct"]
summary={"signals_with_universe_snapshot":len(out),"signals_total":len(signals),
         "universe_size_median":float(out.universe_size.median()) if len(out) else None,
         "universe_symbols_loaded":len(data),"current_active_universe_proxy":len(symbols),
         "universe_source":universe_source,
         "historical_universe_warning":"Uses current active USDT perpetual contracts filtered by onboardDate; delisted contracts are missing, so cross-sectional ranks have survivorship bias.",
         "candle_rule":"1h candles; only fully closed candles with close_time strictly before signal timestamp are used.",
         "selected_signal_medians":{m:float(out[m].median()) for m in metrics if m in out},
         "selected_signal_top_decile_share":{m:float((out[m+"_pct_rank"]>=0.9).mean()) for m in metrics if m+"_pct_rank" in out},
         "errors_count":len(errors)}
(OUT/"universe_comparison_summary.json").write_text(json.dumps(summary,indent=2))
pd.DataFrame(errors).to_csv(OUT/"universe_download_errors.csv",index=False)
print(json.dumps(summary,indent=2),flush=True)
