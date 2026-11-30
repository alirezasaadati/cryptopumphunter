# XAU Sweep → IFVG → Trendline Break (experimental)

Isolated research files on branch `test/xau-sweep-ifvg`. Production code on `main` is untouched. No orders are placed.

Run: `pip install -r xau_sweep_ifvg/requirements.txt && python xau_sweep_ifvg/backtest.py --days 60`

The script requests Kraken Futures public `trade` candles for `PF_XAUUSD` at 5m, then derives closed 15m and 1h bars. It writes JSON and CSV reports.

This is a mechanical interpretation of the described video sequence: H1/M15 confirmed swing liquidity → M15 sweep + opposing FVG inversion → M5 trendline break → entry next 5m open. Provisional assumptions not specified by the video: 2R target, 0.8% max stop distance, 0.05% fee and 0.02% slippage per side, 24h time exit. Same-bar SL/TP resolves to SL; one position at a time. Results are research only.