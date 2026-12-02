#!/usr/bin/env python3
"""Kraken Futures 1H trend + 15m trendline breakout/retest engine.

Signal-only research engine. It never places orders.
Input CSVs: <SYMBOL>_15m.csv and <SYMBOL>_1h.csv with columns:
timestamp,open,high,low,close,volume. timestamp is UTC candle OPEN time.
"""
from __future__ import annotations
import argparse, json
from pathlib import Path
import numpy as np
import pandas as pd

LEVERAGE = 10
MARGIN_TARGET = 0.30
FEE_PER_SIDE = 0.0004
SLIPPAGE_PER_SIDE = 0.0002
PIVOT_LEFT = 2
PIVOT_RIGHT = 2
MAX_RETEST_BARS = 12
BREAK_ATR_BUFFER = 0.10
RETEST_ATR_TOLERANCE = 0.25
STOP_ATR_BUFFER = 0.20
MIN_BREAK_BODY_ATR = 0.50
MIN_BREAK_VOLUME_RATIO = 1.20
MAX_STOP_DISTANCE_PCT = 0.025
MIN_STOP_DISTANCE_PCT = 0.0025

def load_csv(path: Path) -> pd.DataFrame:
    df = pd.read_csv(path)
    required = ["timestamp", "open", "high", "low", "close", "volume"]
    missing = [c for c in required if c not in df.columns]
    if missing:
        raise ValueError(f"{path}: missing columns {missing}")
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df = df.set_index("timestamp").sort_index()
    return df[["open", "high", "low", "close", "volume"]].astype(float).loc[lambda x: ~x.index.duplicated(keep="last")]

def add_atr(df: pd.DataFrame, period: int = 14) -> pd.DataFrame:
    out = df.copy()
    prev = out.close.shift(1)
    tr = pd.concat([out.high-out.low, (out.high-prev).abs(), (out.low-prev).abs()], axis=1).max(axis=1)
    out["atr"] = tr.ewm(alpha=1/period, adjust=False, min_periods=period).mean()
    return out

def hourly_trend(df: pd.DataFrame) -> pd.Series:
    """Trend is evaluated only on completed 1h candles."""
    x = df.close
    ema20 = x.ewm(span=20, adjust=False, min_periods=20).mean()
    ema50 = x.ewm(span=50, adjust=False, min_periods=50).mean()
    rising = ema50 > ema50.shift(3)
    falling = ema50 < ema50.shift(3)
    result = pd.Series("NEUTRAL", index=df.index, dtype="object")
    result.loc[(x > ema20) & (ema20 > ema50) & rising] = "LONG"
    result.loc[(x < ema20) & (ema20 < ema50) & falling] = "SHORT"
    return result

def confirmed_pivots(values: np.ndarray, end: int, kind: str) -> list[int]:
    """Return pivot indices confirmed by end; right-side candles must already exist."""
    found = []
    # Bound the pivot search to recent structure; rescanning full history is quadratic.
    search_start = max(PIVOT_LEFT, end - 120)
    for p in range(search_start, end - PIVOT_RIGHT + 1):
        window = values[p-PIVOT_LEFT:p+PIVOT_RIGHT+1]
        v = values[p]
        if kind == "high" and v == np.max(window) and np.count_nonzero(window == v) == 1:
            found.append(p)
        elif kind == "low" and v == np.min(window) and np.count_nonzero(window == v) == 1:
            found.append(p)
    return found

def line_value(i1: int, y1: float, i2: int, y2: float, at: int) -> float:
    return y1 + (y2-y1) * (at-i1) / (i2-i1)

def trendline_for(df: pd.DataFrame, i: int, side: str):
    # Pivots are confirmed only after their right-hand candles close.
    if i < PIVOT_LEFT + PIVOT_RIGHT + 3:
        return None
    if side == "LONG":
        pivots = confirmed_pivots(df.high.to_numpy(), i, "high")
        if len(pivots) < 2:
            return None
        a, b = pivots[-2:]
        if df.high.iloc[b] >= df.high.iloc[a]:
            return None
        return (a, float(df.high.iloc[a]), b, float(df.high.iloc[b]))
    pivots = confirmed_pivots(df.low.to_numpy(), i, "low")
    if len(pivots) < 2:
        return None
    a, b = pivots[-2:]
    if df.low.iloc[b] <= df.low.iloc[a]:
        return None
    return (a, float(df.low.iloc[a]), b, float(df.low.iloc[b]))

def net_margin_return(side: str, entry: float, exit_price: float) -> float:
    gross = (exit_price-entry)/entry if side == "LONG" else (entry-exit_price)/entry
    costs = 2 * (FEE_PER_SIDE + SLIPPAGE_PER_SIDE)
    return (gross-costs) * LEVERAGE

def target_price(side: str, entry: float) -> float:
    # 30% net margin objective after assumed round-trip fees + slippage.
    move = MARGIN_TARGET / LEVERAGE + 2 * (FEE_PER_SIDE + SLIPPAGE_PER_SIDE)
    return entry * (1 + move) if side == "LONG" else entry * (1 - move)

def generate_signals(symbol_15m: pd.DataFrame, symbol_1h: pd.DataFrame,
                     btc_1h: pd.DataFrame | None, symbol: str) -> list[dict]:
    df = add_atr(symbol_15m)
    sym_trend = hourly_trend(symbol_1h)
    # Candle timestamps are opens; decisions use completed candle close timestamps.
    sym_trend.index = sym_trend.index + pd.Timedelta(hours=1)
    btc_trend = None
    if btc_1h is not None and not btc_1h.empty:
        btc_trend = hourly_trend(btc_1h)
        btc_trend.index = btc_trend.index + pd.Timedelta(hours=1)
    close_times = df.index + pd.Timedelta(minutes=15)
    signals = []
    state = None
    for i in range(max(60, PIVOT_LEFT+PIVOT_RIGHT+5), len(df)):
        t = close_times[i]
        st = sym_trend.asof(t) if len(sym_trend) else "NEUTRAL"
        # BTC direction is deliberately not used as a gate; each contract is evaluated independently.
        side = st if st in ("LONG", "SHORT") else None
        # Hybrid policy: longs remain independent; shorts require BTC 1h bearish alignment.
        if side == "SHORT":
            btc_side = btc_trend.asof(t) if btc_trend is not None and len(btc_trend) else "NEUTRAL"
            if btc_side != "SHORT":
                side = None
        if side is None:
            state = None
            continue
        row = df.iloc[i]
        atr = row.atr
        if not np.isfinite(atr) or atr <= 0:
            continue

        # Expire stale breakout state. A new trendline may be formed after expiry.
        if state and (i - state["break_i"] > MAX_RETEST_BARS or state["side"] != side):
            state = None

        if state is None:
            line = trendline_for(df, i, side)
            if line is None:
                continue
            a, ya, b, yb = line
            level = line_value(a, ya, b, yb, i)
            prior_level = line_value(a, ya, b, yb, i-1)
            vol_avg = df.volume.iloc[max(0, i-20):i].mean()
            body = abs(row.close-row.open)
            if side == "LONG":
                broke = df.close.iloc[i-1] <= prior_level + BREAK_ATR_BUFFER*atr and row.close > level + BREAK_ATR_BUFFER*atr
                candle_ok = row.close > row.open and body >= MIN_BREAK_BODY_ATR*atr
            else:
                broke = df.close.iloc[i-1] >= prior_level - BREAK_ATR_BUFFER*atr and row.close < level - BREAK_ATR_BUFFER*atr
                candle_ok = row.close < row.open and body >= MIN_BREAK_BODY_ATR*atr
            volume_ok = np.isfinite(vol_avg) and vol_avg > 0 and row.volume >= MIN_BREAK_VOLUME_RATIO*vol_avg
            if broke and candle_ok and volume_ok:
                state = {"side": side, "break_i": i, "a": a, "ya": ya, "b": b, "yb": yb, "break_level": level}
            continue

        level = line_value(state["a"], state["ya"], state["b"], state["yb"], i)
        tolerance = RETEST_ATR_TOLERANCE * atr
        if side == "LONG":
            touched = row.low <= level + tolerance
            held = row.close > level and row.close > row.open
            if touched and held:
                entry = float(row.close)
                zone_low = min(float(df.low.iloc[state["break_i"]:i+1].min()), float(row.low))
                sl = zone_low - STOP_ATR_BUFFER*atr
                risk_pct = (entry-sl)/entry
                if MIN_STOP_DISTANCE_PCT <= risk_pct <= MAX_STOP_DISTANCE_PCT:
                    signals.append({"symbol":symbol,"side":side,"signal_time":t.isoformat(),"entry":entry,"stop":sl,
                                    "target":target_price(side,entry),"risk_pct":risk_pct*100,
                                    "trendline":level,"break_time":close_times[state["break_i"]].isoformat()})
                state = None
        else:
            touched = row.high >= level - tolerance
            held = row.close < level and row.close < row.open
            if touched and held:
                entry = float(row.close)
                zone_high = max(float(df.high.iloc[state["break_i"]:i+1].max()), float(row.high))
                sl = zone_high + STOP_ATR_BUFFER*atr
                risk_pct = (sl-entry)/entry
                if MIN_STOP_DISTANCE_PCT <= risk_pct <= MAX_STOP_DISTANCE_PCT:
                    signals.append({"symbol":symbol,"side":side,"signal_time":t.isoformat(),"entry":entry,"stop":sl,
                                    "target":target_price(side,entry),"risk_pct":risk_pct*100,
                                    "trendline":level,"break_time":close_times[state["break_i"]].isoformat()})
                state = None
    return signals

def backtest(symbol: str, m15: pd.DataFrame, m1h: pd.DataFrame, btc1h: pd.DataFrame) -> list[dict]:
    signals = generate_signals(m15, m1h, btc1h, symbol)
    df = add_atr(m15)
    close_times = df.index + pd.Timedelta(minutes=15)
    results = []
    last_exit = None
    for sig in signals:
        t = pd.Timestamp(sig["signal_time"])
        if last_exit is not None and t < last_exit:
            continue
        i = close_times.get_indexer([t])[0]
        outcome, exit_time, exit_price = "OPEN", None, None
        for j in range(i+1, len(df)):
            bar = df.iloc[j]
            hit_sl = bar.low <= sig["stop"] if sig["side"] == "LONG" else bar.high >= sig["stop"]
            hit_tp = bar.high >= sig["target"] if sig["side"] == "LONG" else bar.low <= sig["target"]
            if hit_sl:
                outcome, exit_time, exit_price = "SL", close_times[j], sig["stop"]
                break
            if hit_tp:
                outcome, exit_time, exit_price = "TP", close_times[j], sig["target"]
                break
        pnl = net_margin_return(sig["side"], sig["entry"], exit_price) if exit_price is not None else None
        if exit_time is not None:
            last_exit = exit_time
        results.append({**sig,"outcome":outcome,"exit_time":exit_time.isoformat() if exit_time is not None else "",
                        "exit_price":exit_price,"net_margin_return_pct":round(pnl*100,4) if pnl is not None else None})
    return results

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default="data")
    ap.add_argument("--symbols", default="")  # comma-separated; empty = discover *_15m.csv except BTC
    ap.add_argument("--output", default="trendline_retest_trades.csv")
    args = ap.parse_args()
    root = Path(args.data_dir)
    symbols = [s.strip() for s in args.symbols.split(",") if s.strip()]
    if not symbols:
        symbols = sorted(p.name[:-8] for p in root.glob("*_15m.csv") if p.name != "BTC_15m.csv")
    btc_path = root / "BTC_1h.csv"
    btc1h = load_csv(btc_path) if btc_path.exists() else None
    if btc1h is None:
        print("WARNING: BTC_1h.csv missing; SHORT signals will be blocked by the hybrid BTC filter.")
    trades = []
    for sym in symbols:
        m15_path, h1_path = root/f"{sym}_15m.csv", root/f"{sym}_1h.csv"
        if not m15_path.exists() or not h1_path.exists():
            print(f"SKIP {sym}: missing {m15_path.name} or {h1_path.name}")
            continue
        trades.extend(backtest(sym, load_csv(m15_path), load_csv(h1_path), btc1h))
    out = pd.DataFrame(trades)
    out.to_csv(args.output, index=False)
    closed = out[out.outcome.isin(["TP","SL"])] if not out.empty else out
    wins = int((closed.outcome=="TP").sum()) if not closed.empty else 0
    losses = int((closed.outcome=="SL").sum()) if not closed.empty else 0
    print(json.dumps({"symbols":symbols,"signals":len(out),"closed":len(closed),"tp":wins,"sl":losses,
        "win_rate_pct":round(wins/len(closed)*100,2) if len(closed) else None,
        "avg_net_margin_return_pct":round(float(closed.net_margin_return_pct.mean()),4) if len(closed) else None,
        "sum_net_margin_return_pct":round(float(closed.net_margin_return_pct.sum()),4) if len(closed) else None,
        "assumptions":{"leverage":LEVERAGE,"target_net_margin_pct":MARGIN_TARGET*100,
        "fees_per_side_pct":FEE_PER_SIDE*100,"slippage_per_side_pct":SLIPPAGE_PER_SIDE*100,
        "max_retest_bars":MAX_RETEST_BARS,"stop_range_pct":[MIN_STOP_DISTANCE_PCT*100,MAX_STOP_DISTANCE_PCT*100]}},indent=2))

if __name__ == "__main__":
    main()
