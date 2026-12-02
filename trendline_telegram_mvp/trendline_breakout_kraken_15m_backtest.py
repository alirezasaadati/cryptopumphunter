#!/usr/bin/env python3
"""Faithful candle-by-candle backtest of the user's 15m Kraken trendline-breakout code."""
import csv, json, time
from datetime import datetime, timezone
import requests
import numpy as np
import pandas as pd
from scipy.signal import find_peaks

TIMEFRAME = 15
LOOKBACK = 50
MIN_MARKET_CAP = 5_000_000
MAX_MARKET_CAP = 1_000_000_000_000
RISK_REWARD = 2.0
MAP = {"BTC":"XBTUSD","ETH":"ETHUSD","SOL":"SOLUSD","XRP":"XRPUSD","ADA":"ADAUSD","DOGE":"DOGEUSD","DOT":"DOTUSD","LINK":"LINKUSD","LTC":"LTCUSD"}
S = requests.Session()
S.headers.update({"User-Agent":"kraken-15m-trendline-breakout-backtest/1.0"})

def get_symbols():
    data = S.get("https://api.coinpaprika.com/v1/tickers", timeout=30).json()
    best = {}
    for coin in data:
        symbol = coin.get("symbol", "").upper()
        if symbol not in MAP:
            continue
        cap = coin.get("quotes", {}).get("USD", {}).get("market_cap", 0) or 0
        if MIN_MARKET_CAP <= cap <= MAX_MARKET_CAP and (symbol not in best or cap > best[symbol][1]):
            best[symbol] = (MAP[symbol], cap)
    return [(sym, *best[sym]) for sym in MAP if sym in best]

def get_ohlc(pair):
    data = S.get("https://api.kraken.com/0/public/OHLC",
                params={"pair":pair, "interval":TIMEFRAME}, timeout=30).json()
    if data.get("error"):
        raise RuntimeError(str(data["error"]))
    key = next(k for k in data["result"] if k != "last")
    df = pd.DataFrame(data["result"][key],
        columns=["time","open","high","low","close","vwap","volume","count"])
    for col in ["open","high","low","close","volume"]:
        df[col] = df[col].astype(float)
    df["time"] = df["time"].astype(int)
    # Kraken's final OHLC row is the currently-forming candle: exclude it.
    return df.iloc[:-1].reset_index(drop=True)

def detect_breakout(df):
    if len(df) < LOOKBACK:
        return None
    recent = df.tail(LOOKBACK).reset_index(drop=True)
    highs = recent["high"].to_numpy()
    lows = recent["low"].to_numpy()
    closes = recent["close"].to_numpy()
    high_peaks, _ = find_peaks(highs, distance=5)
    low_peaks, _ = find_peaks(-lows, distance=5)
    last_close, prev_close = closes[-1], closes[-2]
    current_idx = len(recent) - 1

    if len(high_peaks) >= 2:
        h1, h2 = high_peaks[-2], high_peaks[-1]
        if highs[h2] < highs[h1]:
            slope = (highs[h2] - highs[h1]) / (h2 - h1)
            intercept = highs[h1] - slope * h1
            line_price = slope * current_idx + intercept
            if prev_close <= line_price and last_close > line_price:
                entry = last_close
                sl = min(lows[-3:]) * 0.995
                tp = entry + (entry - sl) * RISK_REWARD
                if sl < entry:
                    return {"dir":"LONG","entry":entry,"sl":sl,"tp":tp}

    if len(low_peaks) >= 2:
        l1, l2 = low_peaks[-2], low_peaks[-1]
        if lows[l2] > lows[l1]:
            slope = (lows[l2] - lows[l1]) / (l2 - l1)
            intercept = lows[l1] - slope * l1
            line_price = slope * current_idx + intercept
            if prev_close >= line_price and last_close < line_price:
                entry = last_close
                sl = max(highs[-3:]) * 1.005
                tp = entry - (sl - entry) * RISK_REWARD
                if sl > entry and tp > 0:
                    return {"dir":"SHORT","entry":entry,"sl":sl,"tp":tp}
    return None

def main():
    symbols = get_symbols()
    print("Eligible unique symbols:", [(s,p,round(c)) for s,p,c in symbols], flush=True)
    all_trades, errors, diagnostics = [], [], {"candles_checked":0,"signals":0,"long":0,"short":0}
    per_symbol = []
    for symbol, pair, cap in symbols:
        try:
            df = get_ohlc(pair)
            local = {"candles":len(df),"signals":0,"long":0,"short":0,"tp":0,"sl":0,"open":0}
            start = LOOKBACK - 1
            for i in range(start, len(df)):
                diagnostics["candles_checked"] += 1
                sig = detect_breakout(df.iloc[:i+1])
                if not sig:
                    continue
                outcome, exit_time, exit_price = "OPEN", None, None
                # Evaluate from the next candle; if both levels touched in one candle, conservatively count SL.
                for j in range(i+1, len(df)):
                    bar = df.iloc[j]
                    if sig["dir"] == "LONG":
                        hit_sl, hit_tp = bar.low <= sig["sl"], bar.high >= sig["tp"]
                    else:
                        hit_sl, hit_tp = bar.high >= sig["sl"], bar.low <= sig["tp"]
                    if hit_sl:
                        outcome, exit_time, exit_price = "SL", int(bar.time), sig["sl"]
                        break
                    if hit_tp:
                        outcome, exit_time, exit_price = "TP", int(bar.time), sig["tp"]
                        break
                net_pct = None
                if exit_price is not None:
                    gross = (exit_price/sig["entry"]-1) if sig["dir"]=="LONG" else (sig["entry"]/exit_price-1)
                    net_pct = (gross - 0.0008) * 100  # assumed 0.04% fee each side
                row = {"symbol":symbol,"pair":pair,
                    "signal_utc":datetime.fromtimestamp(int(df.time.iloc[i]),tz=timezone.utc).isoformat(),
                    "side":sig["dir"],"entry":sig["entry"],"sl":sig["sl"],"tp":sig["tp"],
                    "outcome":outcome,
                    "exit_time_utc":datetime.fromtimestamp(exit_time,tz=timezone.utc).isoformat() if exit_time else "",
                    "net_return_pct":round(net_pct,5) if net_pct is not None else ""}
                all_trades.append(row)
                local["signals"] += 1
                local[sig["dir"].lower()] += 1
                local[outcome.lower()] += 1
                diagnostics["signals"] += 1
                diagnostics[sig["dir"].lower()] += 1
            per_symbol.append({"symbol":symbol,"pair":pair,"market_cap_usd":cap,**local})
            print(f"{symbol}: {len(df)} closed candles, {local['signals']} signals (L{local['long']}/S{local['short']}), TP{local['tp']}/SL{local['sl']}/OPEN{local['open']}", flush=True)
        except Exception as e:
            errors.append({"symbol":symbol,"pair":pair,"error":str(e)})
            print(f"{symbol} ERROR: {e}", flush=True)
        time.sleep(1.1)
    closed = [t for t in all_trades if t["outcome"] in ("TP","SL")]
    wins = sum(t["outcome"]=="TP" for t in closed)
    summary = {"exchange":"Kraken Spot","timeframe":"15m","lookback":LOOKBACK,
        "rr":RISK_REWARD,"available_window_hours":round((720-1)*15/60,2),
        "symbols_scanned":len(symbols),"signals":len(all_trades),
        "long":sum(t["side"]=="LONG" for t in all_trades),
        "short":sum(t["side"]=="SHORT" for t in all_trades),
        "tp":wins,"sl":len(closed)-wins,"open_unresolved":len(all_trades)-len(closed),
        "win_rate_closed_pct":round(100*wins/len(closed),2) if closed else None,
        "avg_net_return_closed_pct":round(float(np.mean([t["net_return_pct"] for t in closed])),5) if closed else None,
        "diagnostics":diagnostics,"per_symbol":per_symbol,"errors":errors,
        "caveats":["Uses the exact supplied 15m breakout rules; no EMA, RSI, volume, or session filters were added.",
        "CoinPaprika current market caps proxy the code's market-cap filter; historical caps are not reconstructed.",
        "Kraken OHLC endpoint supplies only the latest 720 candles (about 7.5 days) and the still-open candle is excluded.",
        "If SL and TP are both touched in one candle, SL is counted first.",
        "Assumed fees: 0.04% per side; slippage is not modeled.",
        "Repeated signals on subsequent candles are allowed, matching the scanner's repeated scan behavior; positions are not serialized or netted."]}
    with open("kraken_15m_trendline_trades.csv","w",newline="") as f:
        fields=["symbol","pair","signal_utc","side","entry","sl","tp","outcome","exit_time_utc","net_return_pct"]
        w=csv.DictWriter(f,fieldnames=fields); w.writeheader(); w.writerows(all_trades)
    with open("kraken_15m_trendline_summary.json","w") as f:
        json.dump(summary,f,indent=2)
    print("SUMMARY_JSON="+json.dumps(summary),flush=True)

if __name__ == "__main__":
    main()

# Backtest workflow trigger commit.
