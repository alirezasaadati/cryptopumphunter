#!/usr/bin/env python3
"""Faithful historical backtest of the supplied Kraken spot 5m trendline scalper.

The public Kraken OHLC endpoint exposes at most 720 candles per pair. Therefore
this run is a recent-window diagnostic (~60 hours), not a multi-week backtest.
Telegram sending is intentionally excluded.
"""
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import requests
from scipy.signal import find_peaks

TIMEFRAME = 5
MIN_MARKET_CAP = 5_000_000
MAX_MARKET_CAP = 1_000_000_000_000
LOOKBACK = 60
EMA_TREND_PERIOD = 50
RSI_PERIOD = 14
RSI_LONG_MIN = 55
RSI_SHORT_MAX = 45
PULLBACK_WINDOW = 2
BREAKOUT_BUFFER = 0.001
MIN_VOLUME_MULT = 1.8
RISK_REWARD = 1.3
ALLOWED_SESSIONS_UTC = [(7, 9), (12, 16)]
SYMBOL_MAP = {
    "BTC": "XBTUSD", "ETH": "ETHUSD", "SOL": "SOLUSD",
    "XRP": "XRPUSD", "ADA": "ADAUSD", "DOGE": "DOGEUSD",
    "DOT": "DOTUSD", "LINK": "LINKUSD", "LTC": "LTCUSD",
    "BCH": "BCHUSD",
}
BASE = "https://api.kraken.com/0/public"
OUT = Path("kraken_spot_scalp_5m")
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "trendline-scalp-backtest/1.0"})


def active_session(ts):
    hour = datetime.fromtimestamp(int(ts), timezone.utc).hour
    return any(a <= hour < b for a, b in ALLOWED_SESSIONS_UTC)


def get_market_caps():
    r = SESSION.get("https://api.coinpaprika.com/v1/tickers", timeout=40)
    r.raise_for_status()
    rows = {}
    for coin in r.json():
        sym = str(coin.get("symbol", "")).upper()
        if sym in SYMBOL_MAP:
            cap = coin.get("quotes", {}).get("USD", {}).get("market_cap", 0) or 0
            rows[sym] = float(cap)
    return rows


def get_ohlc(pair):
    r = SESSION.get(f"{BASE}/OHLC", params={"pair": pair, "interval": TIMEFRAME}, timeout=30)
    r.raise_for_status()
    payload = r.json()
    if payload.get("error"):
        raise RuntimeError(";".join(payload["error"]))
    key = next(k for k in payload["result"] if k != "last")
    df = pd.DataFrame(payload["result"][key], columns=[
        "time", "open", "high", "low", "close", "vwap", "volume", "count"
    ])
    for c in ["open", "high", "low", "close", "volume"]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df["time"] = pd.to_numeric(df["time"], errors="coerce").astype("int64")
    df = df.dropna().drop_duplicates("time").sort_values("time").reset_index(drop=True)
    # Kraken's final OHLC row is the still-forming candle; never trade on it.
    if len(df) > 1:
        df = df.iloc[:-1].reset_index(drop=True)
    return df


def detect_signal(df, idx):
    if idx + 1 < LOOKBACK or idx < EMA_TREND_PERIOD + 4:
        return None
    recent = df.iloc[idx - LOOKBACK + 1:idx + 1].reset_index(drop=True)
    closes = recent["close"].to_numpy(float)
    highs = recent["high"].to_numpy(float)
    lows = recent["low"].to_numpy(float)
    volumes = recent["volume"].to_numpy(float)
    vol_ma = float(np.mean(volumes[-20:]))
    if not np.isfinite(vol_ma) or vol_ma <= 0 or volumes[-1] < vol_ma * MIN_VOLUME_MULT:
        return None

    ema = float(df["close"].iloc[:idx + 1].ewm(span=EMA_TREND_PERIOD, adjust=False).mean().iloc[-1])
    delta = pd.Series(closes).diff()
    gain = delta.where(delta > 0, 0).rolling(RSI_PERIOD).mean()
    loss = (-delta.where(delta < 0, 0)).rolling(RSI_PERIOD).mean()
    rs = gain / loss.replace(0, np.nan)
    rsi_series = 100 - (100 / (1 + rs))
    rsi = float(rsi_series.iloc[-1]) if pd.notna(rsi_series.iloc[-1]) else 50.0
    high_peaks, _ = find_peaks(highs, distance=3)
    low_peaks, _ = find_peaks(-lows, distance=3)
    last_close = closes[-1]
    prev_close = closes[-2]
    current_idx = len(recent) - 1

    if len(high_peaks) >= 2:
        a, b = high_peaks[-2], high_peaks[-1]
        p1, p2 = highs[a], highs[b]
        if p2 < p1:
            slope = (p2 - p1) / (b - a)
            line = slope * current_idx + (p1 - slope * a)
            if prev_close <= line and last_close > line * (1 + BREAKOUT_BUFFER) and last_close > ema and rsi > RSI_LONG_MIN:
                for j in range(max(0, current_idx - PULLBACK_WINDOW), current_idx):
                    if lows[j] <= line * 1.001 and closes[j] > line:
                        entry = last_close
                        sl = lows[j] * 0.997
                        if sl < entry:
                            return {"side":"LONG","entry":entry,"sl":sl,"tp":entry+(entry-sl)*RISK_REWARD,"rsi":rsi,"vol_ratio":volumes[-1]/vol_ma}

    if len(low_peaks) >= 2:
        a, b = low_peaks[-2], low_peaks[-1]
        p1, p2 = lows[a], lows[b]
        if p2 > p1:
            slope = (p2 - p1) / (b - a)
            line = slope * current_idx + (p1 - slope * a)
            if prev_close >= line and last_close < line * (1 - BREAKOUT_BUFFER) and last_close < ema and rsi < RSI_SHORT_MAX:
                for j in range(max(0, current_idx - PULLBACK_WINDOW), current_idx):
                    if highs[j] >= line * 0.999 and closes[j] < line:
                        entry = last_close
                        sl = highs[j] * 1.003
                        if sl > entry:
                            return {"side":"SHORT","entry":entry,"sl":sl,"tp":entry-(sl-entry)*RISK_REWARD,"rsi":rsi,"vol_ratio":volumes[-1]/vol_ma}
    return None


def evaluate_trade(df, signal_idx, sig):
    for j in range(signal_idx + 1, len(df)):
        candle = df.iloc[j]
        if sig["side"] == "LONG":
            hit_sl = candle.low <= sig["sl"]
            hit_tp = candle.high >= sig["tp"]
        else:
            hit_sl = candle.high >= sig["sl"]
            hit_tp = candle.low <= sig["tp"]
        # Conservative intrabar ambiguity handling: stop wins if both are touched.
        if hit_sl:
            return "SL", j, -1.0
        if hit_tp:
            return "TP", j, RISK_REWARD
    return "OPEN", None, None


def main():
    OUT.mkdir(exist_ok=True)
    caps = get_market_caps()
    all_trades, symbol_rows, errors = [], [], []
    for symbol, pair in SYMBOL_MAP.items():
        cap = caps.get(symbol, 0)
        if not (MIN_MARKET_CAP <= cap <= MAX_MARKET_CAP):
            symbol_rows.append({"symbol":symbol,"market_cap":cap,"status":"excluded_market_cap","candles":0,"trades":0})
            continue
        try:
            df = get_ohlc(pair)
            if len(df) < LOOKBACK + 5:
                raise RuntimeError(f"only {len(df)} closed candles")
            trades = []
            busy_until = -1
            for i in range(LOOKBACK - 1, len(df) - 1):
                if i <= busy_until or not active_session(df.iloc[i].time):
                    continue
                sig = detect_signal(df, i)
                if not sig:
                    continue
                outcome, exit_idx, r_mult = evaluate_trade(df, i, sig)
                # Keep one position per pair open at a time; no overlapping entries.
                busy_until = exit_idx if exit_idx is not None else len(df) - 1
                rec = {
                    "symbol":symbol,"pair":pair,"signal_time":datetime.fromtimestamp(int(df.iloc[i].time),timezone.utc).isoformat(),
                    "side":sig["side"],"entry":sig["entry"],"sl":sig["sl"],"tp":sig["tp"],
                    "rsi":sig["rsi"],"vol_ratio":sig["vol_ratio"],"outcome":outcome,
                    "exit_time":datetime.fromtimestamp(int(df.iloc[exit_idx].time),timezone.utc).isoformat() if exit_idx is not None else None,
                    "r_multiple":r_mult,
                }
                trades.append(rec)
                all_trades.append(rec)
            wins = sum(t["outcome"] == "TP" for t in trades)
            losses = sum(t["outcome"] == "SL" for t in trades)
            opened = sum(t["outcome"] == "OPEN" for t in trades)
            symbol_rows.append({
                "symbol":symbol,"pair":pair,"market_cap":cap,"status":"ok","candles":len(df),
                "from_utc":datetime.fromtimestamp(int(df.time.iloc[0]),timezone.utc).isoformat(),
                "to_utc":datetime.fromtimestamp(int(df.time.iloc[-1]),timezone.utc).isoformat(),
                "trades":len(trades),"tp":wins,"sl":losses,"open":opened,
                "win_rate_decisive_pct":round(100*wins/(wins+losses),2) if wins+losses else None,
                "net_R_resolved":round(sum(t["r_multiple"] or 0 for t in trades),4)
            })
        except Exception as e:
            errors.append({"symbol":symbol,"pair":pair,"error":str(e)})
            symbol_rows.append({"symbol":symbol,"pair":pair,"status":"error","error":str(e)})
        time.sleep(1.1)

    decisive = [t for t in all_trades if t["outcome"] in ("TP","SL")]
    tp = sum(t["outcome"] == "TP" for t in decisive)
    sl = sum(t["outcome"] == "SL" for t in decisive)
    summary = {
        "market":"Kraken Spot","timeframe_minutes":TIMEFRAME,
        "data_limit_note":"REST OHLC maximum 720 candles per pair; at 5m this is approximately 60 hours. This is a recent-window diagnostic, not a long-horizon validation.",
        "market_cap_filter_usd":[MIN_MARKET_CAP,MAX_MARKET_CAP],
        "symbols_requested":len(SYMBOL_MAP),"symbols_ok":sum(x.get("status")=="ok" for x in symbol_rows),
        "signals":len(all_trades),"tp":tp,"sl":sl,"open":sum(t["outcome"]=="OPEN" for t in all_trades),
        "decisive_win_rate_pct":round(100*tp/(tp+sl),2) if tp+sl else None,
        "net_R_resolved":round(sum(t["r_multiple"] or 0 for t in decisive),4),
        "assumptions":["closed candles only","one open trade per symbol at a time","if TP and SL touch in the same candle, count SL first","fees and slippage excluded","current CoinPaprika market cap used for symbol eligibility"]
    }
    pd.DataFrame(all_trades).to_csv(OUT/"trades.csv",index=False)
    pd.DataFrame(symbol_rows).to_csv(OUT/"by_symbol.csv",index=False)
    pd.DataFrame(errors).to_csv(OUT/"errors.csv",index=False)
    (OUT/"summary.json").write_text(json.dumps(summary,indent=2),encoding="utf-8")
    print(json.dumps(summary,indent=2))
    print("\nBY SYMBOL")
    print(pd.DataFrame(symbol_rows).to_string(index=False))


if __name__ == "__main__":
    main()
