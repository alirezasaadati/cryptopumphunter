import json, time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import requests

# Alpha Scalper: faithful port of the supplied strategy logic.
# Only the market-data adapter is changed to Kraken Futures public charts.
CONFIG = {
    "symbols": ["NIGHT", "NOM", "OPN", "SCR", "GTC", "RESOLV", "MAGMA"],
    "timeframe": "5m",
    "limit": 1000,
    "days_back": 30,
    "lookback_breakout": 20,
    "vol_mult": 1.5,
    "ema_fast": 20,
    "ema_slow": 50,
    "tp1_pct": 0.020,
    "tp2_pct": 0.060,
    "tp3_pct": 0.120,
    "sl_pct": 0.060,
    "move_sl_to_breakeven_after_tp1": True,
    "max_bars_in_trade": 288,
    "risk_per_trade_pct": 0.01,
    "leverage": 1,
    "fee_pct": 0.0006,
    "initial_equity": 1000.0,
}
KRAKEN_SYMBOLS = {s: f"PF_{s}USD" for s in CONFIG["symbols"]}
BASE_URL = "https://futures.kraken.com/api/charts/v1/trade"
OUT = Path("output")
OUT.mkdir(exist_ok=True)

def fetch_available_contracts():
    """Read Kraken Futures' live instrument catalogue before requesting candles."""
    url = "https://futures.kraken.com/derivatives/api/v3/instruments"
    response = requests.get(url, timeout=30)
    response.raise_for_status()
    instruments = response.json().get("instruments", [])
    if not instruments:
        raise RuntimeError("Kraken Futures returned no instrument catalogue")
    return {str(item.get("symbol", "")).upper() for item in instruments}


def fetch_ohlcv(symbol, days_back, timeframe="5m"):
    contract = KRAKEN_SYMBOLS[symbol]
    end = int(datetime.now(timezone.utc).timestamp())
    start = end - days_back * 86400
    step = 300
    # Keep each request below the chart endpoint's 5,000-candle ceiling.
    chunk_seconds = 4000 * step
    rows = []
    cursor = start
    while cursor < end:
        chunk_end = min(end, cursor + chunk_seconds)
        url = f"{BASE_URL}/{contract}/{timeframe}"
        response = requests.get(url, params={"from": cursor, "to": chunk_end}, timeout=30)
        if response.status_code == 404:
            raise RuntimeError(f"{contract}: Kraken chart endpoint returned 404 (not listed or no archived series)")
        response.raise_for_status()
        payload = response.json()
        candles = payload.get("candles", [])
        for c in candles:
            ts = int(c["time"])
            if ts > 10**12:
                ts //= 1000
            if start <= ts <= end:
                rows.append([ts * 1000, float(c["open"]), float(c["high"]),
                             float(c["low"]), float(c["close"]), float(c["volume"])])
        cursor = chunk_end + 1
        time.sleep(0.15)
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows, columns=["ts", "open", "high", "low", "close", "volume"])
    df = df.drop_duplicates("ts").sort_values("ts").reset_index(drop=True)
    df["dt"] = pd.to_datetime(df["ts"], unit="ms", utc=True).dt.tz_localize(None)
    # Kraken charts may return zero-volume intervals. Preserve them as actual bars.
    return df

def add_indicators(df, cfg):
    df = df.copy()
    df["ema_fast"] = df["close"].ewm(span=cfg["ema_fast"], adjust=False).mean()
    df["ema_slow"] = df["close"].ewm(span=cfg["ema_slow"], adjust=False).mean()
    n = cfg["lookback_breakout"]
    df["hh"] = df["high"].rolling(n).max().shift(1)
    df["ll"] = df["low"].rolling(n).min().shift(1)
    df["vol_avg"] = df["volume"].rolling(n).mean().shift(1)
    return df

def generate_signals(df, cfg):
    df = df.copy()
    long_cond = ((df["close"] > df["hh"]) &
                 (df["volume"] > cfg["vol_mult"] * df["vol_avg"]) &
                 (df["ema_fast"] > df["ema_slow"]))
    short_cond = ((df["close"] < df["ll"]) &
                  (df["volume"] > cfg["vol_mult"] * df["vol_avg"]) &
                  (df["ema_fast"] < df["ema_slow"]))
    df["signal"] = 0
    df.loc[long_cond, "signal"] = 1
    df.loc[short_cond, "signal"] = -1
    return df

def backtest_symbol(df, symbol, cfg):
    trades = []
    equity = cfg["initial_equity"]
    position = None
    for i in range(1, len(df) - 1):
        row = df.iloc[i]
        nxt = df.iloc[i + 1]
        if position is not None:
            side = position["side"]
            entry = position["entry"]
            sl = position["sl"]
            tp1, tp2, tp3 = position["tp1"], position["tp2"], position["tp3"]
            tp1_hit = position["tp1_hit"]
            bars_held = i - position["entry_bar"]
            high, low, close = row["high"], row["low"], row["close"]
            exit_price = None
            exit_reason = None
            if side == 1:
                if low <= sl:
                    exit_price, exit_reason = sl, "SL"
                elif high >= tp3:
                    exit_price, exit_reason = tp3, "TP3"
                elif high >= tp2:
                    exit_price, exit_reason = tp2, "TP2"
                elif high >= tp1 and not tp1_hit:
                    position["tp1_hit"] = True
                    if cfg["move_sl_to_breakeven_after_tp1"]:
                        position["sl"] = entry
                    continue
            else:
                if high >= sl:
                    exit_price, exit_reason = sl, "SL"
                elif low <= tp3:
                    exit_price, exit_reason = tp3, "TP3"
                elif low <= tp2:
                    exit_price, exit_reason = tp2, "TP2"
                elif low <= tp1 and not tp1_hit:
                    position["tp1_hit"] = True
                    if cfg["move_sl_to_breakeven_after_tp1"]:
                        position["sl"] = entry
                    continue
            if exit_price is None and bars_held >= cfg["max_bars_in_trade"]:
                exit_price, exit_reason = close, "TIME"
            if exit_price is not None:
                gross = (exit_price - entry) / entry * side * cfg["leverage"]
                fees = cfg["fee_pct"] * 2 * cfg["leverage"]
                net = gross - fees
                pnl = equity * cfg["risk_per_trade_pct"] * (net / cfg["sl_pct"]) if cfg["sl_pct"] > 0 else 0
                equity += pnl
                trades.append({
                    "symbol": symbol, "side": "LONG" if side == 1 else "SHORT",
                    "entry_time": position["entry_time"], "exit_time": row["dt"],
                    "entry": entry, "exit": exit_price, "reason": exit_reason,
                    "tp1_hit": position["tp1_hit"], "net_pct": net * 100,
                    "pnl": pnl, "equity": equity,
                })
                position = None
        if position is None and row["signal"] != 0:
            side = int(row["signal"])
            entry = nxt["open"]
            if side == 1:
                sl = entry * (1 - cfg["sl_pct"])
                tp1 = entry * (1 + cfg["tp1_pct"])
                tp2 = entry * (1 + cfg["tp2_pct"])
                tp3 = entry * (1 + cfg["tp3_pct"])
            else:
                sl = entry * (1 + cfg["sl_pct"])
                tp1 = entry * (1 - cfg["tp1_pct"])
                tp2 = entry * (1 - cfg["tp2_pct"])
                tp3 = entry * (1 - cfg["tp3_pct"])
            position = {
                "side": side, "entry": entry, "sl": sl, "tp1": tp1,
                "tp2": tp2, "tp3": tp3, "tp1_hit": False,
                "entry_bar": i + 1, "entry_time": nxt["dt"],
            }
    return pd.DataFrame(trades), equity, (position is not None)

def stats(trades, initial_equity):
    if trades.empty:
        return {"trades": 0, "wins": 0, "losses": 0, "win_rate_pct": 0.0,
                "net_pnl": 0.0, "return_pct": 0.0, "max_drawdown_pct": 0.0,
                "exit_reasons": {}, "tp1_hit_count": 0}
    wins = trades[trades["pnl"] > 0]
    losses = trades[trades["pnl"] <= 0]
    curve = trades["equity"].to_numpy()
    peak = np.maximum.accumulate(curve)
    dd = np.where(peak != 0, (curve - peak) / peak, 0)
    final_eq = float(trades["equity"].iloc[-1])
    return {
        "trades": int(len(trades)), "wins": int(len(wins)), "losses": int(len(losses)),
        "win_rate_pct": round(len(wins) / len(trades) * 100, 4),
        "avg_win_pnl": round(float(wins["pnl"].mean()), 6) if len(wins) else 0.0,
        "avg_loss_pnl": round(float(losses["pnl"].mean()), 6) if len(losses) else 0.0,
        "expectancy_pnl": round(float(trades["pnl"].mean()), 6),
        "net_pnl": round(final_eq - initial_equity, 6),
        "final_equity": round(final_eq, 6),
        "return_pct": round((final_eq / initial_equity - 1) * 100, 4),
        "max_drawdown_pct": round(float(dd.min() * 100), 4),
        "tp1_hit_count": int(trades["tp1_hit"].sum()),
        "exit_reasons": {str(k): int(v) for k, v in trades["reason"].value_counts().items()},
    }

def main():
    start_utc = datetime.now(timezone.utc) - timedelta(days=CONFIG["days_back"])
    end_utc = datetime.now(timezone.utc)
    report = {
        "strategy": "Alpha Scalper supplied-code logic",
        "exchange": "Kraken Futures",
        "timeframe": CONFIG["timeframe"],
        "days_back": CONFIG["days_back"],
        "start_utc": start_utc.isoformat(),
        "end_utc": end_utc.isoformat(),
        "parameters": CONFIG,
        "symbols": {},
        "unavailable_or_no_data": {},
    }
    frames = []
    available_contracts = fetch_available_contracts()
    print(f"Kraken Futures instruments loaded: {len(available_contracts)}", flush=True)
    for symbol in CONFIG["symbols"]:
        contract = KRAKEN_SYMBOLS[symbol].upper()
        print(f"\n>>> {symbol} / {contract}", flush=True)
        if contract not in available_contracts:
            report["unavailable_or_no_data"][symbol] = (
                f"{contract} is not present in Kraken Futures' current instrument catalogue"
            )
            print(f"  SKIP: {contract} is not listed by Kraken Futures", flush=True)
            continue
        try:
            df = fetch_ohlcv(symbol, CONFIG["days_back"], CONFIG["timeframe"])
        except Exception as e:
            report["unavailable_or_no_data"][symbol] = str(e)
            print(f"  SKIP: {e}", flush=True)
            continue
        if df.empty or len(df) < 100:
            report["unavailable_or_no_data"][symbol] = f"Only {len(df)} candles; minimum 100"
            print(f"  SKIP: only {len(df)} candles", flush=True)
            continue
        if df["volume"].sum() <= 0:
            report["unavailable_or_no_data"][symbol] = "No traded volume in requested period"
            print("  SKIP: no traded volume in requested period", flush=True)
            continue
        df = generate_signals(add_indicators(df, CONFIG), CONFIG)
        trades, final_eq, open_position = backtest_symbol(df, symbol, CONFIG)
        report["symbols"][symbol] = {
            "contract": KRAKEN_SYMBOLS[symbol],
            "candles": int(len(df)),
            "first_candle_utc": df["dt"].iloc[0].isoformat(),
            "last_candle_utc": df["dt"].iloc[-1].isoformat(),
            "signal_count": int((df["signal"] != 0).sum()),
            "long_signals": int((df["signal"] == 1).sum()),
            "short_signals": int((df["signal"] == -1).sum()),
            "open_position_at_end": bool(open_position),
            "per_symbol_final_equity": round(float(final_eq), 6),
            "stats": stats(trades, CONFIG["initial_equity"]),
        }
        if not trades.empty:
            frames.append(trades)
        print(json.dumps(report["symbols"][symbol], indent=2), flush=True)

    if frames:
        combined = pd.concat(frames, ignore_index=True).sort_values("exit_time").reset_index(drop=True)
        combined.to_csv(OUT / "trades.csv", index=False)
        # Preserve the supplied script's aggregate convention: sum the independently
        # compounded per-symbol trade PnLs onto one 1,000-unit starting balance.
        eq = CONFIG["initial_equity"]
        curve = []
        for _, trade in combined.iterrows():
            eq += float(trade["pnl"])
            curve.append(eq)
        combined["aggregate_equity"] = curve
        combined.to_csv(OUT / "trades_with_aggregate_equity.csv", index=False)
        report["aggregate_as_supplied_code"] = stats(
            combined.assign(equity=combined["aggregate_equity"]), CONFIG["initial_equity"])
        report["aggregate_warning"] = (
            "The supplied code compounds each symbol independently from the full initial_equity, "
            "then adds those PnLs to one aggregate balance. Aggregate equity is therefore not a "
            "single-account portfolio simulation when symbols overlap."
        )
    else:
        report["aggregate_as_supplied_code"] = stats(pd.DataFrame(), CONFIG["initial_equity"])
    (OUT / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print("\nFINAL REPORT")
    print(json.dumps(report, indent=2), flush=True)

if __name__ == "__main__":
    main()
