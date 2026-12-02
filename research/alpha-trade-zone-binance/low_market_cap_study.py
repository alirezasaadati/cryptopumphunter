import json, time, requests
from pathlib import Path
import pandas as pd

ROOT=Path("research/alpha-trade-zone-binance")
OUT=Path("output/alpha_trade_zone")
OUT.mkdir(parents=True,exist_ok=True)
BASE="https://api.coinpaprika.com/v1"
S=requests.Session()
S.headers.update({"User-Agent":"ATZ-low-market-cap-research/1.0"})
signals=pd.read_csv(ROOT/"signals.csv")
signals["signal_time_utc"]=pd.to_datetime(signals["signal_time_utc"],utc=True)
start=signals.signal_time_utc.min().strftime("%Y-%m-%d")
end=signals.signal_time_utc.max().strftime("%Y-%m-%d")

def get_json(url,params=None):
    r=S.get(url,params=params,timeout=30)
    r.raise_for_status()
    return r.json()

# CoinPaprika free catalogue; exact symbol matching avoids ticker substring errors.
catalog=get_json(f"{BASE}/coins")
catalog_df=pd.DataFrame(catalog)
catalog_df["symbol_norm"]=catalog_df.symbol.astype(str).str.upper()
catalog_df=catalog_df[catalog_df.symbol_norm.isin(set(signals.symbol.astype(str).str.upper()))]
mapping={}
for sym in sorted(set(signals.symbol.astype(str).str.upper())):
    c=catalog_df[catalog_df.symbol_norm==sym].copy()
    # Prefer active exact-symbol listings. If more than one exists, keep all candidates
    # and resolve using historical market-cap availability, never silently assume a match.
    mapping[sym]=c[["id","name","is_active","type"]].to_dict("records") if len(c) else []

rows=[]
cache={}
for sym, candidates in mapping.items():
    if not candidates:
        rows.append({"symbol":sym,"mapping_status":"not_found","coinpaprika_id":None})
        continue
    candidate_results=[]
    for coin in candidates:
        cid=coin["id"]
        try:
            hist=get_json(f"{BASE}/tickers/{cid}/historical",{"start":start,"end":end,"interval":"1d"})
            h=pd.DataFrame(hist)
            if not h.empty and "timestamp" in h:
                h["timestamp"]=pd.to_datetime(h.timestamp,utc=True)
                candidate_results.append((coin,h))
            time.sleep(0.12)
        except Exception as e:
            print(f"history error {sym}/{cid}: {str(e)[:120]}",flush=True)
    # Choose unique candidate if exactly one; for ambiguous tickers select the
    # highest-cap same-day candidate but flag ambiguity for manual review.
    if not candidate_results:
        rows.append({"symbol":sym,"mapping_status":"history_unavailable","coinpaprika_id":None})
        continue
    def score(item):
        coin,h=item
        vals=h.market_cap.dropna() if "market_cap" in h else pd.Series(dtype=float)
        return float(vals.max()) if len(vals) else -1
    candidate_results.sort(key=score,reverse=True)
    coin,h=candidate_results[0]
    ambiguous=len(candidates)>1
    cache[sym]=(coin,h)
    for _,sig in signals[signals.symbol.astype(str).str.upper()==sym].iterrows():
        t=sig.signal_time_utc
        # Use the latest daily market-cap observation at or before signal timestamp.
        eligible=h[h.timestamp<=t]
        if eligible.empty:
            rows.append({"signal_id":int(sig.signal_id),"symbol":sym,"signal_time_utc":t.isoformat(),
                         "mapping_status":"no_prior_daily_snapshot","coinpaprika_id":coin["id"]})
            continue
        point=eligible.iloc[-1]
        mc=float(point.market_cap) if pd.notna(point.get("market_cap")) else None
        if mc is None:
            bucket="unknown"
        elif mc<50_000_000:
            bucket="microcap_lt_50m"
        elif mc<200_000_000:
            bucket="smallcap_50m_200m"
        else:
            bucket="mid_large_ge_200m"
        rows.append({"signal_id":int(sig.signal_id),"signal_time_utc":t.isoformat(),
                     "symbol":sym,"side":sig.side,"coin_name":coin["name"],
                     "coinpaprika_id":coin["id"],"market_cap_usd":mc,
                     "market_cap_observation_utc":point.timestamp.isoformat(),
                     "market_cap_bucket":bucket,
                     "mapping_status":"ambiguous_symbol_review" if ambiguous else "exact_symbol_unique",
                     "candidate_count":len(candidates),
                     "market_cap_age_hours":round((t-point.timestamp).total_seconds()/3600,2)})

out=pd.DataFrame(rows)
out.to_csv(OUT/"low_market_cap_signal_classification.csv",index=False)
valid=out[out.get("market_cap_usd",pd.Series(index=out.index,dtype=float)).notna()].copy() if "market_cap_usd" in out else pd.DataFrame()
summary={
 "signals_total":int(len(signals)),
 "signals_classified":int(valid.signal_id.nunique()) if "signal_id" in valid else 0,
 "unique_signal_symbols":int(signals.symbol.nunique()),
 "mapped_symbols":int(sum(1 for x in cache)),
 "mapping_unavailable_symbols":[s for s,c in mapping.items() if not c],
 "ambiguous_symbols":[s for s,c in mapping.items() if len(c)>1],
 "bucket_signal_counts":valid.drop_duplicates("signal_id").market_cap_bucket.value_counts().to_dict() if len(valid) else {},
 "bucket_signal_percentages":(valid.drop_duplicates("signal_id").market_cap_bucket.value_counts(normalize=True)*100).round(1).to_dict() if len(valid) else {},
 "thresholds_usd":{"microcap_max":50000000,"smallcap_max":200000000},
 "method":"CoinPaprika daily historical ticker market_cap; latest observation at or before each UTC signal timestamp. Free API supports one year of daily historical market-cap points. Daily snapshots are not intraday exact.",
 "source":"https://api.coinpaprika.com/v1/tickers/{coin_id}/historical",
 "caveats":["Ticker-only matching can be ambiguous; flagged for review.","CoinPaprika market cap is aggregated circulating market cap, not Binance futures market cap.","Daily snapshot may be up to 24h old.","Free catalogue coverage is limited to top 2,000 coins; missing does not prove zero market cap."]
}
(OUT/"low_market_cap_summary.json").write_text(json.dumps(summary,indent=2))
print(json.dumps(summary,indent=2),flush=True)
