#!/usr/bin/env python3
"""KST-only multi-timeframe Kraken Futures backtest; one raw download per symbol."""
import json, time
from pathlib import Path
import numpy as np
import pandas as pd
import backtest as bt

DAYS = 30
TOP = 15
TIMEFRAMES = (1, 3, 5, 10, 15, 30, 45, 60, 240)
TP_SL = 0.03
ROC_PERIODS = (10, 15, 20, 30)
ROC_SMOOTH = (10, 10, 10, 15)
ROC_WEIGHTS = (1, 2, 3, 4)
SIGNAL_LENGTH = 9


def add_kst(frame):
    x = frame.copy()
    kst = pd.Series(0.0, index=x.index)
    for period, smooth, weight in zip(ROC_PERIODS, ROC_SMOOTH, ROC_WEIGHTS):
        roc = (x.close / x.close.shift(period) - 1.0) * 100.0
        kst = kst + weight * roc.rolling(smooth, min_periods=smooth).mean()
    x["kst"] = kst
    x["kst_signal"] = kst.rolling(SIGNAL_LENGTH, min_periods=SIGNAL_LENGTH).mean()
    prev_kst, prev_sig = x.kst.shift(1), x.kst_signal.shift(1)
    x["long_signal"] = (prev_kst <= prev_sig) & (x.kst > x.kst_signal)
    x["short_signal"] = (prev_kst >= prev_sig) & (x.kst < x.kst_signal)
    return x


def simulate(frame, symbol, tf):
    rows, i, n = [], 1, len(frame)
    while i < n - 1:
        long_sig, short_sig = bool(frame.long_signal.iloc[i]), bool(frame.short_signal.iloc[i])
        if long_sig == short_sig:
            i += 1
            continue
        side, entry_idx = (1 if long_sig else -1), i + 1
        entry = float(frame.open.iloc[entry_idx])
        if not np.isfinite(entry) or entry <= 0:
            i += 1
            continue
        stop, target = entry * (1.0 - side * TP_SL), entry * (1.0 + side * TP_SL)
        outcome, exit_idx = "UNRESOLVED", n - 1
        for j in range(entry_idx, n):
            high, low = float(frame.high.iloc[j]), float(frame.low.iloc[j])
            stop_hit = low <= stop if side == 1 else high >= stop
            target_hit = high >= target if side == 1 else low <= target
            if stop_hit:
                outcome, exit_idx = "LOSS", j
                break
            if target_hit:
                outcome, exit_idx = "WIN", j
                break
        rows.append({"symbol": symbol, "timeframe": f"{tf}m",
            "side": "LONG" if side == 1 else "SHORT",
            "signal_time": frame.timestamp.iloc[i].isoformat(),
            "entry_time": frame.timestamp.iloc[entry_idx].isoformat(),
            "exit_time": frame.timestamp.iloc[exit_idx].isoformat(),
            "entry": entry, "stop": stop, "target": target,
            "tp_pct": 3.0, "sl_pct": 3.0, "outcome": outcome,
            "bars_held": exit_idx - entry_idx,
            "kst_at_signal": float(frame.kst.iloc[i]),
            "signal_line_at_signal": float(frame.kst_signal.iloc[i])})
        i = exit_idx + 1 if outcome != "UNRESOLVED" else n
    return rows


def summarize(rows):
    if not rows:
        return {"trades": 0, "wins": 0, "losses": 0, "unresolved": 0,
                "resolved": 0, "win_rate_pct": None, "long_trades": 0,
                "short_trades": 0, "long_win_rate_pct": None,
                "short_win_rate_pct": None, "avg_bars_held_resolved": None}
    d = pd.DataFrame(rows)
    wins, losses = int((d.outcome == "WIN").sum()), int((d.outcome == "LOSS").sum())
    unresolved, resolved = int((d.outcome == "UNRESOLVED").sum()), wins + losses
    def side_rate(side):
        s = d[(d.side == side) & (d.outcome != "UNRESOLVED")]
        return round(float((s.outcome == "WIN").mean()) * 100, 2) if len(s) else None
    return {"trades": int(len(d)), "wins": wins, "losses": losses,
        "unresolved": unresolved, "resolved": resolved,
        "win_rate_pct": round(wins / resolved * 100, 2) if resolved else None,
        "long_trades": int((d.side == "LONG").sum()),
        "short_trades": int((d.side == "SHORT").sum()),
        "long_win_rate_pct": side_rate("LONG"), "short_win_rate_pct": side_rate("SHORT"),
        "avg_bars_held_resolved": round(float(d[d.outcome != "UNRESOLVED"].bars_held.mean()), 2) if resolved else None}


def main():
    out = Path("kst_multi_tf_results")
    out.mkdir(parents=True, exist_ok=True)
    (out / "data").mkdir(exist_ok=True)
    end, start = int(time.time()), int(time.time()) - DAYS * 86400
    selected = bt.universe(TOP)
    universe, all_by_tf = [], {tf: [] for tf in TIMEFRAMES}
    for ticker in selected:
        symbol = str(ticker["symbol"]).upper()
        label = "BTC" if symbol == "PF_XBTUSD" else symbol
        print(f"FETCH {symbol}", flush=True)
        raw = bt.download_1m(symbol, start, end)
        raw.to_csv(out / "data" / f"{label}_1m.csv", index=False)
        coverage = ((raw.timestamp.iloc[-1] - raw.timestamp.iloc[0]).total_seconds() / 86400
                    if len(raw) > 1 else 0.0)
        if len(raw) < DAYS * 1440 * 0.85:
            print(f"SKIP {symbol}: only {coverage:.1f} days of 1m data", flush=True)
            continue
        item = {"symbol": symbol, "pair": ticker.get("pair"),
                "volumeQuote24h": ticker.get("volumeQuote"),
                "one_minute_candles": int(len(raw)), "coverage_days": round(coverage, 2)}
        for tf in TIMEFRAMES:
            frame = add_kst(bt.resample(raw, tf))
            trades = simulate(frame, symbol, tf)
            all_by_tf[tf].extend(trades)
            item[f"{tf}m_candles"] = int(len(frame))
        universe.append(item)
        print(f"DONE {symbol}: " + json.dumps({str(tf): summarize([x for x in all_by_tf[tf] if x["symbol"] == symbol]) for tf in TIMEFRAMES}), flush=True)
        time.sleep(0.08)
    if not any(x["symbol"] == "PF_XBTUSD" for x in universe):
        raise RuntimeError("BTC has insufficient data; aborting benchmark")
    if len(universe) < 6:
        raise RuntimeError(f"Only {len(universe)} symbols have sufficient data")
    combined_rows, results = [], {}
    for tf in TIMEFRAMES:
        rows = all_by_tf[tf]
        df = pd.DataFrame(rows)
        df.to_csv(out / f"trades_{tf}m.csv", index=False)
        by_side = {side: summarize([x for x in rows if x["side"] == side]) for side in ("LONG", "SHORT")}
        results[f"{tf}m"] = {"overall": summarize(rows), "by_side": by_side,
            "by_symbol": [{"symbol": s, **summarize([x for x in rows if x["symbol"] == s])}
                          for s in [u["symbol"] for u in universe]]}
        combined_rows.extend(rows)
        print(f"FINAL_{tf}M " + json.dumps(results[f"{tf}m"]["overall"]), flush=True)
    summary = {"strategy": "KST crossover only; no other indicators or filters",
        "parameters": {"history_days": DAYS, "timeframes_minutes": list(TIMEFRAMES),
            "universe": "BTC + top 15 Kraken Futures USD-quoted crypto perpetuals by 24h quote volume",
            "roc_periods": list(ROC_PERIODS), "roc_smoothing_sma": list(ROC_SMOOTH),
            "weights": list(ROC_WEIGHTS), "signal_line": "SMA 9 of KST",
            "entry": "next candle open after crossover on completed candle",
            "take_profit": "3%", "stop_loss": "3%", "same_candle_collision": "stop-loss first",
            "overlap": "one active trade per symbol per timeframe; signals while a trade is open are ignored",
            "unresolved": "open at end of data; excluded from resolved win-rate denominator",
            "costs": "fees, spread, slippage, funding and liquidation are not modeled",
            "universe_bias": "current 24h volume ranking introduces survivorship / selection bias"},
        "symbols": len(universe), "universe_details": universe, "results": results}
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    print("MULTI_TF_FINAL_SUMMARY " + json.dumps({tf: results[tf]["overall"] for tf in results}, indent=2), flush=True)


if __name__ == "__main__":
    main()
