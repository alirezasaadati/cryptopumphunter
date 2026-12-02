import json
from pathlib import Path
import numpy as np
import pandas as pd
from backtest_binance import load_window

OUT = Path("output/alpha_trade_zone")
OUT.mkdir(parents=True, exist_ok=True)
CHARTS = [
    ("31748", "2026-11-24T06:21:00Z"),
    ("31850", "2026-11-26T17:14:00Z"),
    ("31862", "2026-11-27T08:58:00Z"),
]

def analyze(df, chart_id, stamp):
    t = pd.Timestamp(stamp)
    pre = df[df.time < t].tail(24*60).copy()
    fut = df[(df.time >= t) & (df.time <= t + pd.Timedelta(hours=24))].copy()
    if len(pre) < 120 or len(fut) < 60:
        return {"message_id": chart_id, "chart_time_utc": stamp, "status": "INSUFFICIENT_DATA",
                "pre_candles": len(pre), "future_candles": len(fut)}
    c = pre.close.to_numpy()
    # Candidate descending resistance: local highs over preceding 12h, then fit
    # a line to the last 3 meaningful swing highs, requiring negative slope.
    highs = pre.high.to_numpy()
    pivots = [i for i in range(2, len(highs)-2)
              if highs[i] >= max(highs[i-2:i+3])]
    pivots = [i for i in pivots if i >= len(pre)-12*60]
    chosen = pivots[-3:]
    line_ok = len(chosen) >= 2
    slope = intercept = np.nan
    if line_ok:
        x = np.array(chosen, dtype=float)
        y = highs[chosen]
        slope, intercept = np.polyfit(x, y, 1)
        line_ok = slope < 0
    idx = len(pre)-1
    resistance_now = slope*idx+intercept if line_ok else np.nan
    resistance_next = slope*(idx+60)+intercept if line_ok else np.nan
    close_now = float(pre.close.iloc[-1])
    mom1h = (close_now/float(pre.close.iloc[-61])-1)*100
    mom4h = (close_now/float(pre.close.iloc[-241])-1)*100 if len(pre)>=241 else np.nan
    breakout = bool(line_ok and close_now > resistance_now)
    vol_ratio = float(pre.volume.iloc[-1] / max(pre.volume.tail(20).mean(),1e-12))
    future_close = {}
    for h in (1,4,12,24):
        target = t + pd.Timedelta(hours=h)
        ix = (fut.time-target).abs().idxmin()
        future_close[f"return_{h}h_pct"] = (float(fut.loc[ix,"close"])/close_now-1)*100
    future_close["max_up_24h_pct"] = (float(fut.high.max())/close_now-1)*100
    future_close["max_down_24h_pct"] = (float(fut.low.min())/close_now-1)*100
    # Did price reclaim the projected line within the next 4h?
    next4 = fut[fut.time <= t+pd.Timedelta(hours=4)]
    if line_ok and not next4.empty:
        rel = next4.copy()
        rel["projected_resistance"] = [slope*(idx+1+i)+intercept for i in range(len(rel))]
        future_close["line_break_within_4h"] = bool((rel.close.to_numpy() > rel.projected_resistance.to_numpy()).any())
    else:
        future_close["line_break_within_4h"] = None
    return {
        "message_id": chart_id, "chart_time_utc": stamp, "status": "OK",
        "pre_candles": len(pre), "future_candles": len(fut),
        "close_at_chart": close_now, "swing_high_count_12h": len(pivots),
        "selected_pivots": len(chosen), "descending_line_fitted": bool(line_ok),
        "resistance_now": resistance_now, "resistance_1h_projection": resistance_next,
        "momentum_1h_pct": mom1h, "momentum_4h_pct": mom4h,
        "volume_last_vs_avg20": vol_ratio, "already_above_line_at_chart": breakout,
        **future_close
    }

def main():
    start = pd.Timestamp("2026-11-23T00:00:00Z")
    end = pd.Timestamp("2026-11-28T12:00:00Z")
    df, market = load_window("FETUSDT", start, end)
    print("FET_DATA", market, len(df), flush=True)
    results = [analyze(df, mid, stamp) for mid, stamp in CHARTS] if not df.empty else [
        {"message_id": mid, "chart_time_utc": stamp, "status": "NO_BINANCE_DATA", "market": market}
        for mid, stamp in CHARTS]
    out = pd.DataFrame(results)
    out.to_csv(OUT / "fet_chart_hypothesis_test.csv", index=False)
    summary = {"symbol":"FETUSDT","market":market,"candles":len(df),
               "chart_count":len(CHARTS),"results":results,
               "limitations":["Chart timestamps are inferred from TradingView image stamps and may differ from Telegram posting time.",
                              "Trendline is approximated from the last three 5-minute-separated local swing highs in the prior 12h; hand-drawn chart line is subjective.",
                              "Three charts are all the same symbol and are not an independent sample."]}
    (OUT / "fet_chart_hypothesis_summary.json").write_text(json.dumps(summary,indent=2,default=str))
    print(json.dumps(summary,indent=2,default=str),flush=True)

if __name__ == "__main__":
    main()
