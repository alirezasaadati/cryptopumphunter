#!/usr/bin/env python3
"""Standalone KST (Know Sure Thing) 30m backtest on Kraken Futures OHLCV."""
import json, time, sys
from pathlib import Path
import numpy as np
import pandas as pd
import backtest as bt

DAYS = 30
TOP = 15
TIMEFRAME_MINUTES = 30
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
    prev_kst = x.kst.shift(1)
    prev_sig = x.kst_signal.shift(1)
    x["long_signal"] = (prev_kst <= prev_sig) & (x.kst > x.kst_signal)
    x["short_signal"] = (prev_kst >= prev_sig) & (x.kst < x.kst_signal)
    return x


def simulate(frame, symbol):
    rows = []
    i = 1
    n = len(frame)
    while i < n - 1:
        long_sig = bool(frame.long_signal.iloc[i])
        short_sig = bool(frame.short_signal.iloc[i])
        if long_sig == short_sig:  # no signal or ambiguous simultaneous signal
            i += 1
            continue
        side = 1 if long_sig else -1
        entry_idx = i + 1
        entry = float(frame.open.iloc[entry_idx])
        if not np.isfinite(entry) or entry <= 0:
            i += 1
            continue
        stop = entry * (1.0 - side * TP_SL)
        target = entry * (1.0 + side * TP_SL)
        outcome = "UNRESOLVED"
        exit_idx = n - 1
        for j in range(entry_idx, n):
            high, low = float(frame.high.iloc[j]), float(frame.low.iloc[j])
            stop_hit = low <= stop if side == 1 else high >= stop
            target_hit = high >= target if side == 1 else low <= target
            # Conservative tie-break: if both levels trade in one candle, stop wins.
            if stop_hit:
                outcome, exit_idx = "LOSS", j
                break
            if target_hit:
                outcome, exit_idx = "WIN", j
                break
        rows.append({
            "symbol": symbol, "timeframe": "30m",
            "side": "LONG" if side == 1 else "SHORT",
            "signal_time": frame.timestamp.iloc[i].isoformat(),
            "entry_time": frame.timestamp.iloc[entry_idx].isoformat(),
            "exit_time": frame.timestamp.iloc[exit_idx].isoformat(),
            "entry": entry, "stop": stop, "target": target,
            "tp_pct": 3.0, "sl_pct": 3.0,
            "outcome": outcome, "bars_held": exit_idx - entry_idx,
            "kst_at_signal": float(frame.kst.iloc[i]),
            "signal_line_at_signal": float(frame.kst_signal.iloc[i]),
        })
        # One open position per symbol; ignore further crosses until trade closes.
        i = exit_idx + 1 if outcome != "UNRESOLVED" else n
    return rows


def summarize(rows):
    if not rows:
        return {"trades": 0, "wins": 0, "losses": 0, "unresolved": 0,
                "resolved": 0, "win_rate_pct": None}
    d = pd.DataFrame(rows)
    wins = int((d.outcome == "WIN").sum())
    losses = int((d.outcome == "LOSS").sum())
    unresolved = int((d.outcome == "UNRESOLVED").sum())
    resolved = wins + losses
    return {
        "trades": int(len(d)), "wins": wins, "losses": losses,
        "unresolved": unresolved, "resolved": resolved,
        "win_rate_pct": round(wins / resolved * 100, 2) if resolved else None,
        "long_trades": int((d.side == "LONG").sum()),
        "short_trades": int((d.side == "SHORT").sum()),
        "long_win_rate_pct": _side_rate(d, "LONG"),
        "short_win_rate_pct": _side_rate(d, "SHORT"),
        "avg_bars_held_resolved": round(float(d[d.outcome != "UNRESOLVED"].bars_held.mean()), 2) if resolved else None,
    }


def _side_rate(d, side):
    s = d[(d.side == side) & (d.outcome != "UNRESOLVED")]
    return round(float((s.outcome == "WIN").mean()) * 100, 2) if len(s) else None


def main():
    out = Path("kst_30m_results")
    out.mkdir(parents=True, exist_ok=True)
    data_dir = out / "data"
    data_dir.mkdir(exist_ok=True)
    end = int(time.time())
    start = end - DAYS * 86400
    selected = bt.universe(TOP)
    universe = []
    baseline_trades = []
    combined_trades = []
    symbol_summaries = []
    symbol_summaries = []
    for ticker in selected:
        symbol = str(ticker["symbol"]).upper()
        label = "BTC" if symbol == "PF_XBTUSD" else symbol
        print(f"FETCH {symbol}", flush=True)
        raw = bt.download_1m(symbol, start, end)
        raw.to_csv(data_dir / f"{label}_1m.csv", index=False)
        coverage = ((raw.timestamp.iloc[-1] - raw.timestamp.iloc[0]).total_seconds() / 86400
                    if len(raw) > 1 else 0.0)
        if len(raw) < DAYS * 1440 * 0.85:
            print(f"SKIP {symbol}: only {coverage:.1f} days of 1m data", flush=True)
            continue
        frame = bt.resample(raw, TIMEFRAME_MINUTES)
        frame = add_kst(frame)
        baseline = simulate(frame, symbol)
        baseline_trades.extend(baseline)
        # Reconstruct confirmed 2h LuxAlgo MTF events; only expose them after HTF candle close.
        frame = bt.map_mtf_events(frame, raw, bt.DETECTION_TF_MAP[TIMEFRAME_MINUTES])
        if frame is None:
            print(f"SKIP {symbol}: insufficient higher-timeframe history", flush=True)
            continue
        bullish = frame["BREAKOUT_LONG"] | frame["TEST_LONG"] | frame["RETEST_LONG"] | frame["REJECTION_LONG"]
        bearish = frame["BREAKOUT_SHORT"] | frame["TEST_SHORT"] | frame["RETEST_SHORT"] | frame["REJECTION_SHORT"]
        frame["long_signal"] = frame["long_signal"] & bullish
        frame["short_signal"] = frame["short_signal"] & bearish
        combined = simulate(frame, symbol)
        combined_trades.extend(combined)
        stats = summarize(combined)
        universe.append({"symbol": symbol, "pair": ticker.get("pair"),
                         "volumeQuote24h": ticker.get("volumeQuote"),
                         "one_minute_candles": int(len(raw)), "coverage_days": round(coverage, 2),
                         "30m_candles": int(len(frame))})
        symbol_summaries.append({"symbol": symbol, "combined": stats, "kst_only": summarize(baseline)})
        print(f"RESULT {symbol}: {json.dumps(stats)}", flush=True)
        time.sleep(0.08)

    if not any(x["symbol"] == "PF_XBTUSD" for x in universe):
        raise RuntimeError("BTC has insufficient data; aborting benchmark")
    if len(universe) < 6:
        raise RuntimeError(f"Only {len(universe)} symbols have sufficient data")

    trades_df = pd.DataFrame(combined_trades)
    trades_df.to_csv(out / "combined_trades.csv", index=False)
    pd.DataFrame(baseline_trades).to_csv(out / "kst_only_trades.csv", index=False)
    overall = summarize(combined_trades)
    baseline_overall = summarize(baseline_trades)
    by_side = {
        side: summarize([t for t in combined_trades if t["side"] == side])
        for side in ("LONG", "SHORT")
    }
    by_outcome = {k: int((trades_df.outcome == k).sum()) for k in ("WIN", "LOSS", "UNRESOLVED")} if len(trades_df) else {}
    summary = {
        "strategy": "KST crossover confirmed by LuxAlgo S&R MTF directional events",
        "parameters": {
            "timeframe": "30m", "history_days": DAYS, "universe": "BTC + top 15 Kraken Futures USD-quoted crypto perpetuals by 24h quote volume",
            "roc_periods": list(ROC_PERIODS), "roc_smoothing_sma": list(ROC_SMOOTH),
            "weights": list(ROC_WEIGHTS), "signal_line": "SMA 9 of KST",
            "long": "KST bullish crossover AND at least one bullish LuxAlgo MTF event (BREAKOUT/TEST/RETEST/REJECTION)",
            "short": "KST bearish crossover AND at least one bearish LuxAlgo MTF event (BREAKOUT/TEST/RETEST/REJECTION)",
            "luxalgo_reconstruction": "Existing causal OHLCV event engine in backtest.py; 2h detection events become available only after 2h candle close; not official TradingView Pine runtime",
            "entry": "next 30m candle open", "take_profit": "3%", "stop_loss": "3%",
            "same_candle_collision": "stop-loss first",
            "overlap": "one active trade per symbol; signals while a trade is open are ignored",
            "unresolved": "open at end of data; excluded from resolved win-rate denominator",
            "costs": "fees, spread, slippage, funding and liquidation are not modeled",
            "universe_bias": "current 24h volume ranking introduces survivorship / selection bias",
        },
        "overall": overall, "kst_only_baseline_same_run": baseline_overall, "by_side": by_side, "by_outcome": by_outcome,
        "by_symbol": symbol_summaries, "universe": universe,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    print("FINAL_SUMMARY " + json.dumps({"combined": overall, "kst_only_baseline_same_run": baseline_overall, "by_side": by_side,
          "by_outcome": by_outcome, "symbols": len(universe)}, indent=2), flush=True)


if __name__ == "__main__":
    main()
