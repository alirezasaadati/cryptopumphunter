#!/usr/bin/env python3
"""Exact Python port of the user-provided BTC price-action backtest, using Kraken Futures OHLC."""
import json
import numpy as np
import pandas as pd

HOURS = 17520
COST = 2 * (0.0005 + 0.0002)
MAX_HOLD = 72

def prepare(d, h):
    d, h = d.copy(), h.copy()
    prev = d["close"].shift()
    tr = pd.concat([d["high"] - d["low"], (d["high"] - prev).abs(),
                    (d["low"] - prev).abs()], axis=1).max(axis=1)
    d["atr"] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    d["support"] = d["low"].rolling(30).min().shift()
    d["resistance"] = d["high"].rolling(30).max().shift()
    e50 = h["close"].ewm(span=50, adjust=False).mean()
    e200 = h["close"].ewm(span=200, adjust=False).mean()
    h["trend"] = np.where((h["close"] > e200) & (e50 > e200), 1,
                          np.where((h["close"] < e200) & (e50 < e200), -1, 0))
    h.loc[h.index < 200, "trend"] = 0
    h["ts"] = (h["ts"] + pd.Timedelta("3h")).astype(d["ts"].dtype)
    return pd.merge_asof(d, h[["ts", "trend"]], on="ts", direction="backward")

def signal_at(d, i):
    if i < 50: return None
    c = d.iloc[i]
    rng = c["high"] - c["low"]
    if rng <= 0 or rng < 0.8 * c["atr"]: return None
    pos = (c["close"] - c["low"]) / rng
    if c["low"] < c["support"] < c["close"] and pos > 0.65 and c["trend"] >= 0:
        side, extreme = 1, c["low"]
    elif c["high"] > c["resistance"] > c["close"] and pos < 0.35 and c["trend"] <= 0:
        side, extreme = -1, c["high"]
    else: return None
    entry = c["close"]
    dist = (entry - extreme) * side + 0.3 * c["atr"]
    if dist > 3 * c["atr"]: return None
    dist = max(dist, 1.2 * c["atr"])
    return {"side": side, "entry": entry, "stop": entry - side * dist,
            "target": entry + side * dist}

def simulate(d, i, sig):
    side, stop = sig["side"], sig["stop"]
    entry = d["open"].iat[i + 1]
    risk = (entry - stop) * side
    if risk <= 0: return None
    target = entry + side * risk
    cost = COST * entry / risk
    for j in range(i + 1, min(i + MAX_HOLD + 1, len(d))):
        op, high, low = d["open"].iat[j], d["high"].iat[j], d["low"].iat[j]
        worst, best = (low, high) if side == 1 else (high, low)
        if (worst - stop) * side <= 0:
            fill = op if (op - stop) * side < 0 else stop
            return (fill - entry) * side / risk - cost, j
        if (best - target) * side >= 0:
            return 1 - cost, j
        if j == i + MAX_HOLD:
            return (d["close"].iat[j] - entry) * side / risk - cost, j
    return None

def report(name, rows):
    r = np.array([x["r"] for x in rows], dtype=float)
    if not len(r):
        return {"name": name, "trades": 0, "wins": 0, "losses": 0, "winRatePct": 0, "totalR": 0, "profitFactor": None}
    loss = -r[r < 0].sum()
    pf = float(r[r > 0].sum() / loss) if loss else None
    return {"name": name, "trades": int(len(r)), "wins": int((r > 0).sum()),
            "losses": int((r <= 0).sum()), "winRatePct": round(float((r > 0).mean() * 100), 2),
            "totalR": round(float(r.sum()), 3), "avgR": round(float(r.mean()), 4),
            "profitFactor": round(pf, 3) if pf is not None else "Infinity"}

def main(path):
    payload = json.load(open(path))
    ds = payload.get("datasets", [])
    if len(ds) != 1 or ds[0].get("symbol") != "PF_XBTUSD":
        raise ValueError("Expected exactly one dataset: PF_XBTUSD")
    raw = pd.DataFrame(ds[0]["bars5m"])
    raw["ts"] = pd.to_datetime(raw["time"], unit="ms")
    raw = raw.drop(columns=["time"]).drop_duplicates("ts").sort_values("ts").set_index("ts")
    ltf = raw.resample("1h", label="left", closed="left").agg({"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna().reset_index()
    htf = raw.resample("4h", label="left", closed="left").agg({"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna().reset_index()
    # Match the supplied script's requested 17,520 hourly candles, excluding incomplete bars.
    cutoff = raw.index.max() + pd.Timedelta(minutes=5)
    ltf = ltf[ltf.ts + pd.Timedelta(hours=1) <= cutoff].tail(HOURS).reset_index(drop=True)
    htf = htf[htf.ts + pd.Timedelta(hours=4) <= cutoff].reset_index(drop=True)
    if len(ltf) < HOURS * 0.98:
        raise ValueError(f"Insufficient BTC 1h history: {len(ltf)} bars; expected about {HOURS}")
    d = prepare(ltf, htf)
    trades, i = [], 0
    while i < len(d) - 1:
        sig = signal_at(d, i)
        out = simulate(d, i, sig) if sig else None
        if out:
            trades.append({"index": i, "side": "LONG" if sig["side"] == 1 else "SHORT", "r": float(out[0]), "exit_index": out[1]})
            i = out[1]
        else: i += 1
    half = len(d) // 2
    groups = {
        "ALL": report("کل", trades),
        "LONG": report("لانگ", [t for t in trades if t["side"] == "LONG"]),
        "SHORT": report("شورت", [t for t in trades if t["side"] == "SHORT"]),
        "YEAR_1": report("سال اول", [t for t in trades if t["index"] < half]),
        "YEAR_2": report("سال دوم", [t for t in trades if t["index"] >= half])
    }
    print(json.dumps({"source": "Kraken Futures PF_XBTUSD 5m OHLC resampled to 1h/4h", "historyDays": round(len(ltf)/24, 2),
      "hourlyBars": len(ltf), "fourHourlyBars": len(htf), "firstBar": str(ltf.ts.iloc[0]), "lastBar": str(ltf.ts.iloc[-1]),
      "costRoundTripPct": COST*100, "maxHoldHours": MAX_HOLD, "strategy": "user code ported without signal/stop/target changes; entry next 1h open",
      "summary": groups, "trades": trades}, indent=2))

if __name__ == "__main__":
    import sys
    main(sys.argv[1])
