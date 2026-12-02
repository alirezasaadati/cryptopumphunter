#!/usr/bin/env python3
"""Kraken 30d walk-forward parameter sweep with strict split boundaries."""
import csv, json, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from trendline_bot import Candle, Signal
from kraken_portfolio_backtest import symbols, candles_for, FEE_PER_SIDE

DAYS = 30
TRAIN_DAYS = 20
WARMUP_MS = 2 * 86400000
BAR_MS = 15 * 60 * 1000
START = int(time.time() * 1000) - DAYS * 86400000
END = int(time.time() * 1000)
SPLIT = START + TRAIN_DAYS * 86400000
PIVOT_LEFT = 2
PIVOT_RIGHT = 2

def ema(values, period=200):
    alpha = 2 / (period + 1)
    out = []
    for i, v in enumerate(values):
        out.append(v if i == 0 else alpha * v + (1-alpha) * out[-1])
    return out

def prepare_symbol(cs):
    """Precompute confirmed pivot state and EMA once per symbol, not once per config."""
    highs, lows, states = [], [], []
    for i in range(len(cs)):
        p = i - PIVOT_RIGHT
        if p >= PIVOT_LEFT:
            hv = cs[p].high
            hvals = [x.high for x in cs[p-PIVOT_LEFT:p]] + [x.high for x in cs[p+1:p+PIVOT_RIGHT+1]]
            if all(hv > x for x in hvals):
                highs.append(p)
            lv = cs[p].low
            lvals = [x.low for x in cs[p-PIVOT_LEFT:p]] + [x.low for x in cs[p+1:p+PIVOT_RIGHT+1]]
            if all(lv < x for x in lvals):
                lows.append(p)
        states.append((highs[-2:], lows[-2:]))
    ema_values = ema([x.close for x in cs])
    return states, ema_values

def make_sig(cs, symbol, i, buffer, rr, trend_filter, state, ema_values):
    if i < 40:
        return None
    c = cs[i]
    highs, lows = state[i]
    e = ema_values[i] if trend_filter else None
    if len(highs) >= 2:
        a, b = highs[-2], highs[-1]
        if b > a and cs[b].high < cs[a].high:
            line = cs[a].high + (cs[b].high - cs[a].high) * (i-a) / (b-a)
            prev = cs[a].high + (cs[b].high - cs[a].high) * (i-1-a) / (b-a)
            if c.close > line*(1+buffer) and cs[i-1].close <= prev*(1+buffer) and (not trend_filter or c.close > e):
                if lows:
                    stop = cs[lows[-1]].low
                    risk = c.close-stop
                    if 0 < risk/c.close < 0.08:
                        return Signal(symbol, "LONG", c.close_time, c.close, stop, c.close+rr*risk, line, "breakout")
    if len(lows) >= 2:
        a, b = lows[-2], lows[-1]
        if b > a and cs[b].low > cs[a].low:
            line = cs[a].low + (cs[b].low - cs[a].low) * (i-a) / (b-a)
            prev = cs[a].low + (cs[b].low - cs[a].low) * (i-1-a) / (b-a)
            if c.close < line*(1-buffer) and cs[i-1].close >= prev*(1-buffer) and (not trend_filter or c.close < e):
                if highs:
                    stop = cs[highs[-1]].high
                    risk = stop-c.close
                    if 0 < risk/c.close < 0.08:
                        return Signal(symbol, "SHORT", c.close_time, c.close, stop, c.close-rr*risk, line, "breakdown")
    return None

def eval_sig(cs, i, sig, split_end):
    """Never use candles at or beyond the active train/test boundary."""
    horizon = sig.candle_time + 48*3600000
    for f in cs[i+1:]:
        if f.open_time >= split_end or f.open_time > horizon:
            break
        if sig.side == "LONG":
            sl, tp = f.low <= sig.stop, f.high >= sig.target
        else:
            sl, tp = f.high >= sig.stop, f.low <= sig.target
        if sl:
            return "SL", ((sig.stop/sig.entry-1) if sig.side == "LONG" else (sig.entry/sig.stop-1))-2*FEE_PER_SIDE
        if tp:
            return "TP", ((sig.target/sig.entry-1) if sig.side == "LONG" else (sig.entry/sig.target-1))-2*FEE_PER_SIDE
    return "OPEN", None

def main():
    syms = symbols()
    print(f"Downloading 30d + warmup candles for {len(syms)} Kraken perpetuals", flush=True)
    data, errors = {}, []
    with ThreadPoolExecutor(max_workers=12) as pool:
        fs = {pool.submit(candles_for, s, START-WARMUP_MS, END): s for s in syms}
        for f in as_completed(fs):
            s = fs[f]
            try:
                data[s] = f.result()
            except Exception as ex:
                errors.append({"symbol": s, "error": str(ex)})
            print(f"Downloaded {len(data)+len(errors)}/{len(syms)}", flush=True)

    print("Precomputing confirmed pivots and EMA arrays...", flush=True)
    prepared = {s: prepare_symbol(cs) for s, cs in data.items()}
    configs = [(b, r, t) for b in (0.002, 0.003, 0.005) for r in (1.5, 2.0, 2.5, 3.0) for t in (False, True)]
    rows = []
    for n, (buf, rr, trend) in enumerate(configs, 1):
        outcomes = {"train": [], "test": []}
        for s, cs in data.items():
            states, ema_values = prepared[s]
            for i, c in enumerate(cs):
                if c.open_time < START or i < 200 or c.open_time >= END:
                    continue
                sig = make_sig(cs, s, i, buf, rr, trend, states, ema_values)
                if not sig:
                    continue
                split = "train" if c.open_time < SPLIT else "test"
                boundary = SPLIT if split == "train" else END
                label, ret = eval_sig(cs, i, sig, boundary)
                outcomes[split].append((label, ret, sig.side))
        for split, vals in outcomes.items():
            closed = [x for x in vals if x[0] in ("TP", "SL")]
            wins = sum(x[0] == "TP" for x in closed)
            avg = (sum(x[1] for x in closed)/len(closed)*100) if closed else None
            rows.append({"buffer_pct": buf*100, "reward_risk": rr, "ema200_filter": trend, "period": split,
                "signals": len(vals), "closed": len(closed), "tp": wins, "sl": len(closed)-wins,
                "open": len(vals)-len(closed),
                "win_rate_pct": round(wins/len(closed)*100, 2) if closed else None,
                "avg_net_return_pct": round(avg, 4) if avg is not None else None})
        print(f"Evaluated config {n}/{len(configs)}", flush=True)

    rows.sort(key=lambda x: (x["period"], x["avg_net_return_pct"] if x["avg_net_return_pct"] is not None else -999), reverse=True)
    with open("kraken_parameter_sweep.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    summary = {"exchange": "Kraken Futures", "days": DAYS, "symbols_downloaded": len(data),
        "download_errors": errors, "split": "first 20 days train, last 10 days out-of-sample test",
        "train_boundary_ms": SPLIT, "test_end_ms": END,
        "evaluation": "Each trade is resolved only with candles inside its own split; unresolved trades remain OPEN.",
        "ranking": "Use test period avg_net_return_pct; exploratory grid, not proof of future profitability",
        "results": rows}
    Path("kraken_parameter_sweep.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2), flush=True)

if __name__ == "__main__":
    main()
