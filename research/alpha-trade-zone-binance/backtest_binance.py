import csv
import io
import json
import time
import zipfile
from collections import defaultdict
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import requests

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "signals.csv"
OUT = Path("output/alpha_trade_zone")
OUT.mkdir(parents=True, exist_ok=True)
BASE = "https://data.binance.vision"
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "AlphaTradeZoneResearch/1.0"})
PRE_HOURS = 24
POST_HOURS = 48
ENTRY_WAIT_HOURS = 24
FEE_PER_SIDE = 0.0004  # illustrative taker fee only; actual tier/discount unknown
LEVERAGES = [10, 20, 30]
CACHE = {}

def day_url(market, symbol, day):
    date = day.strftime("%Y-%m-%d")
    if market == "um":
        return f"{BASE}/data/futures/um/daily/klines/{symbol}/1m/{symbol}-1m-{date}.zip"
    return f"{BASE}/data/spot/daily/klines/{symbol}/1m/{symbol}-1m-{date}.zip"

def month_url(market, symbol, day):
    ym = day.strftime("%Y-%m")
    if market == "um":
        return f"{BASE}/data/futures/um/monthly/klines/{symbol}/1m/{symbol}-1m-{ym}.zip"
    return f"{BASE}/data/spot/monthly/klines/{symbol}/1m/{symbol}-1m-{ym}.zip"

def parse_zip(content):
    with zipfile.ZipFile(io.BytesIO(content)) as zf:
        names = [n for n in zf.namelist() if n.lower().endswith(".csv")]
        if not names:
            return pd.DataFrame()
        raw = zf.read(names[0]).decode("utf-8-sig")
    rows = []
    for row in csv.reader(io.StringIO(raw)):
        if not row or not row[0].strip().lstrip("-").isdigit():
            continue
        if len(row) < 6:
            continue
        try:
            rows.append([int(float(row[0])), *[float(row[i]) for i in range(1, 6)]])
        except (ValueError, IndexError):
            continue
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows, columns=["open_time", "open", "high", "low", "close", "volume"])
    df = df.drop_duplicates("open_time").sort_values("open_time")
    df["time"] = pd.to_datetime(df["open_time"], unit="ms", utc=True)
    return df.reset_index(drop=True)

def get_day(market, symbol, day):
    key = (market, symbol, day.strftime("%Y-%m-%d"))
    if key in CACHE:
        return CACHE[key]
    urls = [day_url(market, symbol, day), month_url(market, symbol, day)]
    for url in urls:
        try:
            r = SESSION.get(url, timeout=35)
            if r.status_code == 404:
                continue
            r.raise_for_status()
            df = parse_zip(r.content)
            if not df.empty:
                CACHE[key] = df
                return df
        except Exception as exc:
            print(f"WARN {symbol} {day.date()} {market}: {exc}", flush=True)
    # Binance public REST fallback covers the still-open/current day before
    # the daily archive is published. Paginate in 1,000-candle chunks.
    if market == "um":
        try:
            day_ts = pd.Timestamp(day)
            day_ts = day_ts.tz_localize("UTC") if day_ts.tzinfo is None else day_ts.tz_convert("UTC")
            start_ms = int(day_ts.timestamp() * 1000)
            end_ms = start_ms + 24 * 60 * 60 * 1000 - 1
            rows = []
            cursor = start_ms
            while cursor <= end_ms:
                r = SESSION.get(
                    "https://fapi.binance.com/fapi/v1/klines",
                    params={"symbol": symbol, "interval": "1m", "startTime": cursor,
                            "endTime": end_ms, "limit": 1000},
                    timeout=25,
                )
                r.raise_for_status()
                batch = r.json()
                if not batch:
                    break
                rows.extend(batch)
                cursor = int(batch[-1][0]) + 60_000
                if len(batch) < 1000:
                    break
            if rows:
                df = pd.DataFrame(
                    [[int(x[0]), float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[5])]
                     for x in rows],
                    columns=["open_time", "open", "high", "low", "close", "volume"],
                ).drop_duplicates("open_time").sort_values("open_time")
                df["time"] = pd.to_datetime(df["open_time"], unit="ms", utc=True)
                CACHE[key] = df.reset_index(drop=True)
                print(f"  REST fallback {symbol} {day.date()}: {len(df)} candles", flush=True)
                return CACHE[key]
        except Exception as exc:
            print(f"WARN REST fallback {symbol} {day.date()}: {exc}", flush=True)
    CACHE[key] = pd.DataFrame()
    return CACHE[key]

def load_window(symbol, start, end):
    days = pd.date_range(start.floor("D"), end.floor("D"), freq="D")
    for market in ("um", "spot"):
        frames = []
        for d in days:
            df = get_day(market, symbol, d.to_pydatetime())
            if not df.empty:
                frames.append(df)
            time.sleep(0.08)
        if frames:
            all_df = pd.concat(frames, ignore_index=True)
            all_df = all_df.drop_duplicates("open_time").sort_values("open_time")
            all_df = all_df[(all_df["time"] >= start) & (all_df["time"] <= end)]
            if not all_df.empty:
                return all_df.reset_index(drop=True), "binance_usdm" if market == "um" else "binance_spot"
    return pd.DataFrame(), "not_found"

def rsi(series, period=14):
    delta = series.diff()
    gain = delta.clip(lower=0).ewm(alpha=1/period, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1/period, adjust=False).mean()
    rs = gain / loss.replace(0, np.nan)
    return 100 - 100 / (1 + rs)

def pre_features(df, signal_time):
    pre = df[df["time"] < signal_time].tail(1440).copy()
    if len(pre) < 60:
        return {"pre_candles": len(pre)}
    close = pre["close"]
    vol = pre["volume"]
    ema20 = close.ewm(span=20, adjust=False).mean().iloc[-1]
    ema50 = close.ewm(span=50, adjust=False).mean().iloc[-1]
    ret_1h = (close.iloc[-1] / close.iloc[-61] - 1) * 100 if len(close) >= 61 else np.nan
    ret_4h = (close.iloc[-1] / close.iloc[-241] - 1) * 100 if len(close) >= 241 else np.nan
    ret_24h = (close.iloc[-1] / close.iloc[0] - 1) * 100
    prev20_high = pre["high"].tail(20).max()
    prev20_low = pre["low"].tail(20).min()
    last = pre.iloc[-1]
    avgvol20 = vol.tail(20).mean()
    atr = (pre["high"] - pre["low"]).tail(14).mean()
    return {
        "pre_candles": len(pre),
        "pre_return_1h_pct": ret_1h,
        "pre_return_4h_pct": ret_4h,
        "pre_return_24h_pct": ret_24h,
        "pre_range_24h_pct": (pre["high"].max()/pre["low"].min()-1)*100,
        "pre_close_vs_ema20_pct": (last["close"]/ema20-1)*100,
        "pre_close_vs_ema50_pct": (last["close"]/ema50-1)*100,
        "ema20_vs_ema50_pct": (ema20/ema50-1)*100,
        "rsi14": rsi(close).iloc[-1],
        "volume_last_vs_avg20": (last["volume"]/avgvol20) if avgvol20 else np.nan,
        "distance_to_24h_high_pct": (pre["high"].max()/last["close"]-1)*100,
        "distance_to_24h_low_pct": (last["close"]/pre["low"].min()-1)*100,
        "breakout_20_up": bool(last["close"] > prev20_high),
        "breakout_20_down": bool(last["close"] < prev20_low),
        "atr14_pct": (atr/last["close"]*100) if last["close"] else np.nan,
    }

def direction_return(side, entry, price):
    return (price / entry - 1) * (1 if side == "LONG" else -1) * 100

def evaluate_one(sig, df, market):
    t = pd.Timestamp(sig["signal_time_utc"])
    if t.tzinfo is None:
        t = t.tz_localize("UTC")
    else:
        t = t.tz_convert("UTC")
    side = str(sig["side"]).upper()
    lo, hi = sorted([float(sig["entry_low"]), float(sig["entry_high"])])
    sl = float(sig["sl"])
    tps = [float(sig[f"tp{i}"]) for i in (1, 2, 3)]
    result = {
        "signal_id": sig["signal_id"], "signal_time_utc": t.isoformat(),
        "symbol": sig["symbol"], "side": side, "market_data": market,
        "entry_low": lo, "entry_high": hi, "tp1": tps[0], "tp2": tps[1], "tp3": tps[2], "sl": sl,
    }
    result.update(pre_features(df, t))
    post = df[(df["time"] >= t) & (df["time"] <= t + pd.Timedelta(hours=POST_HOURS))].copy()
    if post.empty:
        result.update({"entry_status": "NO_POST_SIGNAL_CANDLES", "first_event": "NO_DATA"})
        return result
    wait_end = t + pd.Timedelta(hours=ENTRY_WAIT_HOURS)
    entry_candle = None
    for _, c in post[post["time"] <= wait_end].iterrows():
        if float(c["high"]) >= lo and float(c["low"]) <= hi:
            entry_candle = c
            break
    if entry_candle is None:
        result.update({"entry_status": "NOT_FILLED_WITHIN_24H", "first_event": "NO_ENTRY"})
        return result
    # Mid-zone fill is a transparent modelling assumption, not a verified execution.
    entry = (lo + hi) / 2
    result.update({
        "entry_status": "ZONE_TOUCHED",
        "model_entry_price": entry,
        "entry_touch_time_utc": entry_candle["time"].isoformat(),
        "entry_delay_minutes": (entry_candle["time"] - t).total_seconds()/60,
        "signal_time_close": float(entry_candle["close"]),
    })
    after = post[post["time"] > entry_candle["time"]].copy()  # do not score TP/SL inside the entry candle; intrabar order is unknown
    target_hits = [None, None, None]
    first_event = None
    ambiguous = False
    for _, c in after.iterrows():
        high, low = float(c["high"]), float(c["low"])
        sl_hit = low <= sl if side == "LONG" else high >= sl
        hit_targets = []
        for i, tp in enumerate(tps):
            hit = high >= tp if side == "LONG" else low <= tp
            if hit and target_hits[i] is None:
                target_hits[i] = c["time"].isoformat()
                hit_targets.append(i+1)
        if sl_hit:
            if first_event is None:
                first_event = "SL"
                ambiguous = bool(hit_targets)
                result["first_event_time_utc"] = c["time"].isoformat()
            break
        if hit_targets and first_event is None:
            first_event = f"TP{max(hit_targets)}"
            result["first_event_time_utc"] = c["time"].isoformat()
        # If target 1 is reached, retain target timestamps; continue checking higher targets and SL.
    result["first_event"] = first_event or "NO_TARGET_OR_SL_IN_48H"
    result["same_candle_tp_sl_ambiguous"] = ambiguous
    for i, hit in enumerate(target_hits, 1):
        result[f"tp{i}_hit_time_utc"] = hit or ""
    if first_event == "SL":
        raw_ret = direction_return(side, entry, sl)
    elif first_event and first_event.startswith("TP"):
        idx = int(first_event[2:]) - 1
        raw_ret = direction_return(side, entry, tps[idx])
    else:
        raw_ret = direction_return(side, entry, float(after.iloc[-1]["close"]))
    result["first_event_price_return_pct"] = raw_ret
    for lev in LEVERAGES:
        result[f"gross_return_{lev}x_pct"] = raw_ret * lev
        result[f"illustrative_net_return_{lev}x_pct"] = raw_ret * lev - 2*FEE_PER_SIDE*lev*100
    result["evaluation_end_utc"] = after.iloc[-1]["time"].isoformat() if len(after) else ""
    return result

def main():
    signals = pd.read_csv(DATA)
    signals["signal_time_utc"] = pd.to_datetime(signals["signal_time_utc"], utc=True)
    all_results = []
    symbols = sorted(signals["symbol"].dropna().unique())
    for symbol in symbols:
        subset = signals[signals["symbol"] == symbol]
        start = subset["signal_time_utc"].min() - pd.Timedelta(hours=PRE_HOURS)
        end = subset["signal_time_utc"].max() + pd.Timedelta(hours=POST_HOURS)
        print(f"Downloading {symbol}: {start} -> {end}", flush=True)
        df, market = load_window(symbol + "USDT", start, end)
        print(f"  market={market}, candles={len(df)}", flush=True)
        for _, row in subset.iterrows():
            sig = row.to_dict()
            if df.empty:
                all_results.append({
                    "signal_id": sig["signal_id"], "signal_time_utc": sig["signal_time_utc"].isoformat(),
                    "symbol": symbol, "side": sig["side"], "market_data": market,
                    "entry_status": "NO_BINANCE_DATA", "first_event": "NO_DATA"
                })
            else:
                all_results.append(evaluate_one(sig, df, market))
    result = pd.DataFrame(all_results).sort_values("signal_time_utc")
    result.to_csv(OUT / "signal_candle_results.csv", index=False)
    features = result[result.get("pre_candles", pd.Series(index=result.index, dtype=float)).notna()].copy()
    features.to_csv(OUT / "pre_signal_features.csv", index=False)
    summary = {
        "signals_total": int(len(result)),
        "data_market_counts": result["market_data"].value_counts(dropna=False).to_dict(),
        "entry_status_counts": result["entry_status"].value_counts(dropna=False).to_dict(),
        "first_event_counts": result["first_event"].value_counts(dropna=False).to_dict(),
        "ambiguous_same_candle_count": int(result.get("same_candle_tp_sl_ambiguous", pd.Series(dtype=bool)).fillna(False).sum()),
        "feature_columns": list(features.columns),
        "methodology": {
            "data": "Binance official public daily/monthly 1-minute kline archives",
            "priority": "USD-M futures, spot fallback if USD-M archive is unavailable",
            "pre_signal_window_hours": PRE_HOURS,
            "post_signal_window_hours": POST_HOURS,
            "entry_wait_hours": ENTRY_WAIT_HOURS,
            "entry_fill_assumption": "Midpoint of stated entry band, first 1m candle whose high-low intersects the band",
            "same_candle_rule": "If SL and any TP are touched in the same 1m candle, count SL first and flag ambiguous",
            "fee_assumption": "Illustrative 0.04% per side, not channel-specific; gross returns also reported",
            "leverage": LEVERAGES,
            "caveats": [
                "This is candle-level research, not exchange execution data.",
                "Some signals may be on tokens not listed in Binance archives.",
                "Spot fallback is not equivalent to a perpetual futures contract.",
                "A midpoint entry fill is an assumption; actual fills require tick/order-book data.",
                "No position sizing or partial-exit allocation was specified by the channel.",
                "First-event returns do not model the channel's later DCA, SL edits or partial take-profits."
            ]
        }
    }
    (OUT / "summary.json").write_text(json.dumps(summary, indent=2, default=str), encoding="utf-8")
    print(json.dumps(summary, indent=2, default=str), flush=True)

if __name__ == "__main__":
    main()
