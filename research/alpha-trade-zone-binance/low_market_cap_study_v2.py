import json, time, requests
from pathlib import Path
import numpy as np
import pandas as pd

ROOT=Path("research/alpha-trade-zone-binance")
OUT=Path("output/alpha_trade_zone")
OUT.mkdir(parents=True,exist_ok=True)
BASE="https://api.coinpaprika.com/v1"
S=requests.Session()
S.headers.update({"User-Agent":"ATZ-low-market-cap-research/2.0"})
signals=pd.read_csv(ROOT/"signals.csv")
signals["signal_time_utc"]=pd.to_datetime(signals["signal_time_utc"],utc=True)
signals["symbol_norm"]=signals.symbol.astype(str).str.upper()
signals["entry_mid"]=(pd.to_numeric(signals.entry_low)+pd.to_numeric(signals.entry_high))/2
start=signals.signal_time_utc.min().strftime("%Y-%m-%d")
end=signals.signal_time_utc.max().strftime("%Y-%m-%d")

def get_json(url,params=None):
    r=S.get(url,params=params,timeout=30)
    r.raise_for_status()
    return r.json()

catalog=get_json(f"{BASE}/coins")
cdf=pd.DataFrame(catalog)
cdf["symbol_norm"]=cdf.symbol.astype(str).str.upper()
symbols=sorted(signals.symbol_norm.unique())
candidate_map={}
for sym in symbols:
    c=cdf[cdf.symbol_norm==sym]
    candidates=c[["id","name","is_active","type"]].to_dict("records") if len(c) else []
    # Search endpoint catches symbols omitted from the free top-2,000 catalogue.
    if not candidates:
        try:
            sr=get_json(f"{BASE}/search/",{"q":sym,"c":"currencies","limit":20})
            for item in sr.get("currencies",[]):
                if str(item.get("symbol","")).upper()==sym:
                    candidates.append({"id":item["id"],"name":item.get("name"),"is_active":item.get("is_active"),"type":"search"})
            time.sleep(0.12)
        except Exception as e:
            print(f"search error {sym}: {str(e)[:100]}",flush=True)
    # De-duplicate IDs.
    candidate_map[sym]={x["id"]:x for x in candidates}

history={}
for sym, candidates in candidate_map.items():
    for cid, coin in candidates.items():
        try:
            h=get_json(f"{BASE}/tickers/{cid}/historical",{"start":start,"end":end,"interval":"1d"})
            df=pd.DataFrame(h)
            if not df.empty and "timestamp" in df:
                df["timestamp"]=pd.to_datetime(df.timestamp,utc=True)
                history[cid]=df.sort_values("timestamp")
            time.sleep(0.12)
        except Exception as e:
            print(f"history error {sym}/{cid}: {str(e)[:100]}",flush=True)

# Select one coin ID per ticker using historical USD price versus the signal's
# entry midpoint across all occurrences of that ticker. This reduces ticker collisions.
symbol_choice={}
candidate_audit=[]
for sym, cmap in candidate_map.items():
    sigs=signals[signals.symbol_norm==sym]
    scored=[]
    for cid, coin in cmap.items():
        h=history.get(cid)
        if h is None or h.empty or "price" not in h:
            continue
        errors=[]
        for _,sig in sigs.iterrows():
            eligible=h[h.timestamp<=sig.signal_time_utc]
            if eligible.empty:
                continue
            p=eligible.iloc[-1].get("price")
            if pd.notna(p) and float(p)>0 and float(sig.entry_mid)>0:
                errors.append(abs(np.log(float(p)/float(sig.entry_mid))))
        if errors:
            scored.append({"id":cid,"name":coin.get("name"),"median_log_price_error":float(np.median(errors)),
                           "mean_log_price_error":float(np.mean(errors)),"coverage":len(errors),
                           "candidate_count":len(cmap)})
    scored.sort(key=lambda x:x["median_log_price_error"])
    symbol_choice[sym]=scored
    for rank,x in enumerate(scored,1):
        candidate_audit.append({"symbol":sym,"rank":rank,**x})

rows=[]
for _,sig in signals.iterrows():
    sym=sig.symbol_norm
    scored=symbol_choice.get(sym,[])
    if not scored:
        rows.append({"signal_id":int(sig.signal_id),"signal_time_utc":sig.signal_time_utc.isoformat(),
                     "symbol":sym,"side":sig.side,"mapping_status":"history_unavailable"})
        continue
    best=scored[0]
    second=scored[1] if len(scored)>1 else None
    h=history[best["id"]]
    eligible=h[h.timestamp<=sig.signal_time_utc]
    if eligible.empty:
        rows.append({"signal_id":int(sig.signal_id),"signal_time_utc":sig.signal_time_utc.isoformat(),
                     "symbol":sym,"side":sig.side,"mapping_status":"no_prior_daily_snapshot"})
        continue
    point=eligible.iloc[-1]
    mc=float(point.market_cap) if pd.notna(point.get("market_cap")) else None
    px=float(point.price) if pd.notna(point.get("price")) else None
    price_err=abs(np.log(px/float(sig.entry_mid))) if px and px>0 else None
    if mc is None:
        bucket="unknown"
    elif mc<50_000_000:
        bucket="microcap_lt_50m"
    elif mc<200_000_000:
        bucket="smallcap_50m_200m"
    else:
        bucket="mid_large_ge_200m"
    # Ambiguous ticker is accepted only when price history provides a clear match.
    clear=True
    if best["candidate_count"]>1:
        clear=(best["median_log_price_error"]<=0.35 and
               (second is None or second["median_log_price_error"]-best["median_log_price_error"]>=0.15))
    if price_err is not None and price_err>0.70:
        clear=False
    status=("price_resolved_ambiguous" if best["candidate_count"]>1 and clear else
            "exact_symbol_unique" if best["candidate_count"]==1 and clear else
            "manual_review_low_confidence")
    rows.append({"signal_id":int(sig.signal_id),"signal_time_utc":sig.signal_time_utc.isoformat(),
                 "symbol":sym,"side":sig.side,"entry_mid":float(sig.entry_mid),
                 "coin_name":best["name"],"coinpaprika_id":best["id"],
                 "market_cap_usd":mc,"historical_price_usd":px,
                 "price_vs_entry_abs_log_error":price_err,
                 "candidate_best_median_log_error":best["median_log_price_error"],
                 "candidate_second_median_log_error":second["median_log_price_error"] if second else None,
                 "market_cap_observation_utc":point.timestamp.isoformat(),
                 "market_cap_bucket":bucket,
                 "mapping_status":status,"candidate_count":best["candidate_count"],
                 "market_cap_age_hours":round((sig.signal_time_utc-point.timestamp).total_seconds()/3600,2)})

out=pd.DataFrame(rows)
out.to_csv(OUT/"low_market_cap_signal_classification_v2.csv",index=False)
pd.DataFrame(candidate_audit).to_csv(OUT/"low_market_cap_candidate_audit_v2.csv",index=False)
usable=out[out.mapping_status.isin(["exact_symbol_unique","price_resolved_ambiguous"]) & out.market_cap_usd.notna()]
summary={
 "signals_total":int(len(signals)),
 "signals_classified_any":int(out.market_cap_usd.notna().sum()),
 "signals_high_confidence":int(usable.signal_id.nunique()),
 "symbols_total":int(signals.symbol_norm.nunique()),
 "symbols_with_history":int(len(symbol_choice)),
 "high_confidence_status_counts":usable.mapping_status.value_counts().to_dict(),
 "all_bucket_counts_including_low_confidence":out.market_cap_bucket.value_counts(dropna=True).to_dict(),
 "high_confidence_bucket_counts":usable.market_cap_bucket.value_counts().to_dict(),
 "manual_review_symbols":sorted(out.loc[out.mapping_status=="manual_review_low_confidence","symbol"].unique().tolist()),
 "unavailable_symbols":sorted(out.loc[out.mapping_status.isin(["history_unavailable","no_prior_daily_snapshot"]),"symbol"].unique().tolist()),
 "thresholds_usd":{"microcap_max":50000000,"smallcap_max":200000000},
 "method":"Historical daily CoinPaprika USD price and market cap at latest observation <= signal timestamp. For ambiguous tickers, select candidate minimizing median absolute log price error versus all signal entry midpoints for that ticker. Ambiguous candidate accepted only if best median error <=0.35 and gap to second-best >=0.15; per-signal price error >0.70 is manual review.",
 "limitations":["Daily snapshot can be up to 24h old.","CoinPaprika market cap is circulating market cap, not Binance futures market cap.","Price matching is a disambiguation heuristic, not definitive contract identity.","Free catalogue/search coverage may be incomplete."]
}
(OUT/"low_market_cap_summary_v2.json").write_text(json.dumps(summary,indent=2))
print(json.dumps(summary,indent=2),flush=True)
