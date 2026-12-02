#!/usr/bin/env python3
"""30-day portfolio backtest of the trendline strategy on Kraken Futures perpetuals."""
import argparse, csv, json, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from trendline_bot import Candle, make_signal

BASE = "https://futures.kraken.com"
RESOLUTION = "15m"
BAR_MS = 15 * 60 * 1000
FEE_PER_SIDE = 0.0004  # retained from MVP for cross-exchange comparability

def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": "trendline-kraken-backtest/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.loads(r.read().decode("utf-8"))
    if isinstance(data, dict) and data.get("result") == "error":
        raise RuntimeError(str(data))
    return data

def symbols():
    data = get_json(BASE + "/derivatives/api/v3/tickers")
    tickers = data.get("tickers", [])
    # Only currently listed perpetual contracts; dated futures/options excluded.
    return sorted({t["symbol"].upper() for t in tickers
                   if str(t.get("tag", "")).lower() == "perpetual"
                   and t.get("symbol")})

def candles_for(symbol, start_ms, end_ms):
    q = urllib.parse.urlencode({"from": start_ms // 1000, "to": end_ms // 1000})
    url = f"{BASE}/api/charts/v1/trade/{urllib.parse.quote(symbol)}/{RESOLUTION}?{q}"
    data = get_json(url)
    rows = data.get("candles", []) if isinstance(data, dict) else []
    now = int(time.time() * 1000)
    out = []
    seen = set()
    for r in rows:
        ot = int(r["time"])
        ct = ot + BAR_MS - 1
        if ot in seen or ot < start_ms or ot > end_ms or ct >= now:
            continue
        seen.add(ot)
        out.append(Candle(ot, float(r["open"]), float(r["high"]),
                          float(r["low"]), float(r["close"]),
                          float(r.get("volume", 0)), ct))
    return sorted(out, key=lambda c: c.open_time)

def run_symbol(symbol, start_ms, fetch_start_ms, end_ms):
    cs = candles_for(symbol, fetch_start_ms, end_ms)
    if len(cs) < 60:
        return []
    out = []
    for i, c in enumerate(cs):
        if c.open_time < start_ms or i < 40:
            continue
        sig = make_signal(cs, symbol, i)
        if not sig:
            continue
        outcome, exit_price, exit_time = "OPEN", None, ""
        horizon = sig.candle_time + 48 * 60 * 60 * 1000
        for f in cs[i+1:]:
            if f.open_time > horizon:
                break
            if sig.side == "LONG":
                sl, tp = f.low <= sig.stop, f.high >= sig.target
            else:
                sl, tp = f.high >= sig.stop, f.low <= sig.target
            if sl:  # conservative when both barriers occur in one candle
                outcome, exit_price, exit_time = "SL", sig.stop, f.close_time
                break
            if tp:
                outcome, exit_price, exit_time = "TP", sig.target, f.close_time
                break
        ret = ""
        if exit_price is not None:
            gross = ((exit_price / sig.entry - 1) if sig.side == "LONG"
                     else (sig.entry / exit_price - 1))
            ret = round((gross - 2 * FEE_PER_SIDE) * 100, 4)
        out.append({"symbol": symbol, "side": sig.side,
            "signal_time_utc": datetime.fromtimestamp(sig.candle_time/1000, tz=timezone.utc).isoformat(),
            "entry": sig.entry, "stop": sig.stop, "target": sig.target,
            "outcome": outcome, "exit_time_ms": exit_time,
            "net_return_unlevered_pct": ret})
    return out

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--days", type=int, default=30)
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--output", default="kraken_trendline_portfolio_30d.csv")
    a = p.parse_args()
    now = int(time.time() * 1000)
    start = now - a.days * 86400000
    fetch_start = start - 2 * 86400000
    syms = symbols()
    all_rows, errors = [], []
    print(f"Kraken Futures perpetuals: {len(syms)}")
    with ThreadPoolExecutor(max_workers=a.workers) as ex:
        futs = {ex.submit(run_symbol, s, start, fetch_start, now): s for s in syms}
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                all_rows.extend(fut.result())
            except Exception as e:
                errors.append({"symbol": sym, "error": str(e)})
    all_rows.sort(key=lambda r: r["signal_time_utc"])
    path = Path(a.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    fields = ["symbol","side","signal_time_utc","entry","stop","target","outcome","exit_time_ms","net_return_unlevered_pct"]
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        w.writerows(all_rows)
    closed = [r for r in all_rows if r["outcome"] in ("TP", "SL")]
    wins = sum(r["outcome"] == "TP" for r in closed)
    summary = {
        "exchange": "Kraken Futures",
        "universe": "currently listed perpetual contracts (USD-quoted; not limited to USDT)",
        "timeframe": RESOLUTION, "days": a.days,
        "symbols_scanned": len(syms), "symbols_with_errors": len(errors),
        "signals": len(all_rows), "tp": wins, "sl": len(closed)-wins,
        "open_or_unresolved": len(all_rows)-len(closed),
        "tp_rate_of_decisive": round(100*wins/len(closed), 2) if closed else None,
        "avg_net_return_unlevered_pct": round(sum(float(r["net_return_unlevered_pct"]) for r in closed)/len(closed), 4) if closed else None,
        "long_signals": sum(r["side"] == "LONG" for r in all_rows),
        "short_signals": sum(r["side"] == "SHORT" for r in all_rows),
        "assumptions": "15m trade candles; same trendline rules as MVP; entry at signal close; 48h max holding; SL-first on same-candle TP/SL; 0.04% fee per side retained for comparability; no slippage/funding/leverage/position sizing. Kraken contract quotes and multipliers differ; returns are unlevered price returns."
    }
    Path("kraken_trendline_summary.json").write_text(json.dumps(summary, indent=2))
    Path("kraken_trendline_errors.csv").write_text("symbol,error\n" + "".join(f'{e["symbol"]},{json.dumps(e["error"])}\n' for e in errors))
    print(json.dumps(summary, indent=2))

if __name__ == "__main__":
    main()

# Trigger Kraken Futures backtest workflow.
