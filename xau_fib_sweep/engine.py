#!/usr/bin/env python3
"""Faithful Python port of XAUUSD/BTC PA Long Engine v3 (Fib + Sweep), plus mirrored SHORT."""
import argparse, json, time
from pathlib import Path
from datetime import datetime, timezone
import requests
import numpy as np
import pandas as pd

URL = "https://futures.kraken.com/api/charts/v1/trade/PF_XAUUSD/5m"

def download(days):
    end = int(datetime.now(timezone.utc).timestamp())
    start = end - days * 86400
    rows = []
    for a in range(start, end, 2 * 86400):
        b = min(a + 2 * 86400, end)
        r = requests.get(URL, params={"from": a, "to": b}, timeout=30,
                         headers={"Accept": "application/json"})
        r.raise_for_status()
        payload = r.json()
        if "candles" not in payload:
            raise RuntimeError(f"Unexpected Kraken response: {payload}")
        rows.extend(payload["candles"])
        time.sleep(.15)
    if not rows:
        raise RuntimeError("No PF_XAUUSD candles returned by Kraken Futures.")
    d = pd.DataFrame(rows)
    d["time"] = pd.to_datetime(pd.to_numeric(d["time"]), unit="ms", utc=True)
    for c in ["open", "high", "low", "close", "volume"]:
        d[c] = pd.to_numeric(d[c], errors="coerce")
    return (d.dropna(subset=["time","open","high","low","close"])
             .drop_duplicates("time").sort_values("time").set_index("time"))

def resample(d, rule):
    return d.resample(rule, label="right", closed="left", origin="epoch").agg(
        {"open":"first","high":"max","low":"min","close":"last","volume":"sum"}
    ).dropna(subset=["open","high","low","close"])

def rma(s, n):
    return s.ewm(alpha=1/n, adjust=False, min_periods=n).mean()

def add_indicators(d, ema_len=50, atr_len=14, fib_lookback=20, swing_len=5):
    x = d.copy()
    prev_close = x.close.shift(1)
    tr = pd.concat([x.high-x.low, (x.high-prev_close).abs(),
                    (x.low-prev_close).abs()], axis=1).max(axis=1)
    x["atr"] = rma(tr, atr_len)
    x["ema"] = x.close.ewm(span=ema_len, adjust=False, min_periods=ema_len).mean()
    x["hh"] = x.high.rolling(fib_lookback, min_periods=fib_lookback).max()
    x["ll"] = x.low.rolling(fib_lookback, min_periods=fib_lookback).min()
    x["fib_long"] = x.hh - (x.hh-x.ll)*.618
    x["fib_short"] = x.ll + (x.hh-x.ll)*.618
    # Pivot values become usable only after swing_len right-hand bars have closed.
    x["pivot_low"] = np.nan
    x["pivot_high"] = np.nan
    for i in range(2*swing_len, len(x)):
        p = i-swing_len
        wh = x.high.iloc[p-swing_len:p+swing_len+1].to_numpy()
        wl = x.low.iloc[p-swing_len:p+swing_len+1].to_numpy()
        if x.high.iloc[p] == wh.max() and (wh == x.high.iloc[p]).sum() == 1:
            x.iloc[i, x.columns.get_loc("pivot_high")] = x.high.iloc[p]
        if x.low.iloc[p] == wl.min() and (wl == x.low.iloc[p]).sum() == 1:
            x.iloc[i, x.columns.get_loc("pivot_low")] = x.low.iloc[p]
    x["last_ph"] = x.pivot_high.ffill()
    x["last_pl"] = x.pivot_low.ffill()
    return x

def htf_confirmed(m15):
    h4 = resample(m15, "4h")
    h4["ema50"] = h4.close.ewm(span=50, adjust=False, min_periods=50).mean()
    # Reindex by M15 close time; only fully closed H4 bars (label <= timestamp) are visible.
    return h4[["open","close","ema50"]].reindex(m15.index, method="ffill")

def candle_triggers(row, prev):
    body = abs(row.close-row.open)
    lower = min(row.open,row.close)-row.low
    upper = row.high-max(row.open,row.close)
    bull_engulf = (row.close>row.open and prev.close<prev.open and
                   row.close>=prev.open and row.open<=prev.close)
    bull_pin = lower>body*2.0 and row.close>row.open and upper<body
    bear_engulf = (row.close<row.open and prev.close>prev.open and
                   row.close<=prev.open and row.open>=prev.close)
    bear_pin = upper>body*2.0 and row.close<row.open and lower<body
    return bull_engulf or bull_pin, bear_engulf or bear_pin

def build_signals(m5, min_rr=2.0, rr_fallback=2.5, max_stop_pct=1.0):
    m15 = add_indicators(resample(m5, "15min"))
    htf = htf_confirmed(m15)
    m5_ns = m5.index.asi8
    signals = []
    diag = {k:0 for k in ["indicator_ready","session_ok","long_trend","long_location","long_trigger","long_risk_ok","long_rr_ok","short_trend","short_location","short_trigger","short_risk_ok","short_rr_ok"]}
    for i in range(1, len(m15)):
        row, prev = m15.iloc[i], m15.iloc[i-1]
        if not np.isfinite(row.atr) or not np.isfinite(row.ema) or not np.isfinite(row.hh):
            continue
        h = htf.iloc[i]
        if not np.isfinite(h.ema50):
            continue
        diag["indicator_ready"] += 1
        atr = float(row.atr)
        in_session = row.name.hour in range(8,16) or row.name.hour in range(13,21)
        if not in_session:
            continue
        diag["session_ok"] += 1
        bull_trigger, bear_trigger = candle_triggers(row, prev)
        # LONG: same conditions as Pine v3 (defaults retained).
        near_support = np.isfinite(row.last_pl) and row.close <= row.last_pl + .8*atr
        sweep_low = np.isfinite(row.last_pl) and row.low < row.last_pl and row.close > row.last_pl
        in_fib_long = abs(row.close-row.fib_long) <= .15*atr
        location_long = near_support or sweep_low or in_fib_long
        htf_up = h.close > h.ema50 and h.close > h.open
        long_trend = row.close > row.ema and htf_up
        if long_trend: diag["long_trend"] += 1
        if long_trend and location_long: diag["long_location"] += 1
        if long_trend and location_long and bull_trigger: diag["long_trigger"] += 1
        if long_trend and location_long and bull_trigger:
            sl = min(row.low, prev.low)-1.5*atr
            risk = row.close-sl
            if risk > 0 and risk/row.close*100 <= max_stop_pct:
                diag["long_risk_ok"] += 1
                resistance = float(row.hh) if row.hh > row.close+risk*min_rr else np.nan
                fallback = row.close+risk*rr_fallback
                tp = min(resistance, fallback) if np.isfinite(resistance) else fallback
                rr = (tp-row.close)/risk
                if rr >= min_rr:
                    diag["long_rr_ok"] += 1
                    t = row.name
                    k = int(np.searchsorted(m5_ns, t.value, side="left"))
                    if k < len(m5):
                        signals.append(dict(side="long", signal_time=t.isoformat(),
                            entry_time=m5.index[k].isoformat(), entry=float(m5.open.iloc[k]),
                            stop=float(sl), target=float(tp), signal_close=float(row.close),
                            risk_pct=float(risk/row.close*100), rr=float(rr)))
        # SHORT: exact directional mirror of the Long Engine.
        near_resistance = np.isfinite(row.last_ph) and row.close >= row.last_ph-.8*atr
        sweep_high = np.isfinite(row.last_ph) and row.high > row.last_ph and row.close < row.last_ph
        in_fib_short = abs(row.close-row.fib_short) <= .15*atr
        location_short = near_resistance or sweep_high or in_fib_short
        htf_down = h.close < h.ema50 and h.close < h.open
        short_trend = row.close < row.ema and htf_down
        if short_trend: diag["short_trend"] += 1
        if short_trend and location_short: diag["short_location"] += 1
        if short_trend and location_short and bear_trigger: diag["short_trigger"] += 1
        if short_trend and location_short and bear_trigger:
            sl = max(row.high, prev.high)+1.5*atr
            risk = sl-row.close
            if risk > 0 and risk/row.close*100 <= max_stop_pct:
                diag["short_risk_ok"] += 1
                support = float(row.ll) if row.ll < row.close-risk*min_rr else np.nan
                fallback = row.close-risk*rr_fallback
                tp = max(support, fallback) if np.isfinite(support) else fallback
                rr = (row.close-tp)/risk
                if rr >= min_rr:
                    diag["short_rr_ok"] += 1
                    t = row.name
                    k = int(np.searchsorted(m5_ns, t.value, side="left"))
                    if k < len(m5):
                        signals.append(dict(side="short", signal_time=t.isoformat(),
                            entry_time=m5.index[k].isoformat(), entry=float(m5.open.iloc[k]),
                            stop=float(sl), target=float(tp), signal_close=float(row.close),
                            risk_pct=float(risk/row.close*100), rr=float(rr)))
    return sorted(signals, key=lambda z:z["entry_time"]), diag

def execute(m5, signals, fee=.0005, slippage=.0002, max_hold=288):
    trades, next_free = [], 0
    for s in signals:
        i = int(m5.index.get_indexer([pd.Timestamp(s["entry_time"])])[0])
        if i < 0 or i < next_free:
            continue
        long = s["side"] == "long"
        entry = s["entry"]*(1+slippage if long else 1-slippage)
        stop, target = s["stop"], s["target"]
        end = min(i+max_hold, len(m5)-1)
        exitp, reason, exit_i = None, "TIME", end
        for q in range(i, end+1):
            hi, lo = float(m5.high.iloc[q]), float(m5.low.iloc[q])
            # Conservative same-bar rule: stop is assumed to occur before target.
            if (lo <= stop) if long else (hi >= stop):
                exitp = stop*(1-slippage if long else 1+slippage)
                reason, exit_i = "SL", q
                break
            if (hi >= target) if long else (lo <= target):
                exitp = target*(1-slippage if long else 1+slippage)
                reason, exit_i = "TP", q
                break
        if exitp is None:
            px = float(m5.close.iloc[exit_i])
            exitp = px*(1-slippage if long else 1+slippage)
        gross = (exitp-entry)/entry if long else (entry-exitp)/entry
        net = gross-2*fee
        trades.append({**s,"exit_time":m5.index[exit_i].isoformat(),"exit":exitp,
                       "exit_reason":reason,"gross_pct":gross*100,"net_pct":net*100})
        next_free = exit_i+1
    return trades

def summary(trades):
    if not trades:
        return {"trades":0,"wins":0,"losses":0,"win_rate_pct":0,
                "net_return_pct":0,"profit_factor":None,"max_drawdown_pct":0}
    r = np.array([t["net_pct"]/100 for t in trades])
    eq = np.cumprod(1+r)
    peak = np.maximum.accumulate(np.r_[1.,eq])[1:]
    wins, losses = r[r>0], r[r<0]
    return {"trades":len(r),"wins":int((r>0).sum()),"losses":int((r<=0).sum()),
            "win_rate_pct":round(float((r>0).mean()*100),2),
            "net_return_pct":round(float((eq[-1]-1)*100),3),
            "profit_factor":round(float(wins.sum()/abs(losses.sum())),3) if len(losses) else None,
            "max_drawdown_pct":round(float((eq/peak-1).min()*100),3)}

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--days",type=int,default=60)
    p.add_argument("--min-rr",type=float,default=2.0)
    p.add_argument("--rr-fallback",type=float,default=2.5)
    p.add_argument("--max-stop-pct",type=float,default=1.0)
    p.add_argument("--out",default="reports/xau_fib_sweep_60d")
    a=p.parse_args()
    m5=download(a.days)
    signals,diag=build_signals(m5,a.min_rr,a.rr_fallback,a.max_stop_pct)
    trades=execute(m5,signals)
    report={"strategy":"XAU PA Long Engine v3 (Fib + Sweep) + mirrored Short",
      "symbol":"PF_XAUUSD","source":"Kraken Futures public 5m candles",
      "signal_timeframe":"15m (chart timeframe assumption)",
      "higher_timeframe":"4h (confirmed closed candles only)",
      "execution_timeframe":"5m","days_requested":a.days,
      "data_start":m5.index.min().isoformat(),"data_end":m5.index.max().isoformat(),
      "candles_5m":len(m5),
      "missing_5m_intervals":int(max(0,round((m5.index[-1]-m5.index[0]).total_seconds()/300+1-len(m5)))),
      "assumptions":{"EMA":50,"HTF_EMA":50,"HTF":"4h","fib_lookback":20,
        "fib_level":.618,"fib_tolerance_ATR":.15,"pivot_left_right":5,
        "support_resistance_tolerance_ATR":.8,"ATR":14,"SL_ATR":1.5,
        "min_RR":a.min_rr,"fallback_RR":a.rr_fallback,"max_stop_pct":a.max_stop_pct,
        "sessions_UTC":["08:00-16:00","13:00-21:00"],
        "fee_per_side_pct":.05,"slippage_per_side_pct":.02,
        "same_bar_SL_TP":"SL first","max_holding_5m_bars":288,
        "one_position_at_a_time":True,"entry":"first 5m open after closed 15m signal bar",
        "short_rules":"directional mirror of long; not present in supplied Pine source"},
      "signals_detected":len(signals),"diagnostics":diag,"overall":summary(trades),
      "long":summary([t for t in trades if t["side"]=="long"]),
      "short":summary([t for t in trades if t["side"]=="short"]),"trades":trades}
    out=Path(a.out); out.parent.mkdir(parents=True,exist_ok=True)
    out.with_suffix(".json").write_text(json.dumps(report,indent=2))
    pd.DataFrame(trades).to_csv(out.with_suffix(".csv"),index=False)
    print(json.dumps({k:v for k,v in report.items() if k!="trades"},indent=2))

if __name__=="__main__":
    main()
