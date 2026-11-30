# XAU BOS + Liquidity Grab + Supply/Demand/FVG Retest Engine

Isolated research implementation on `test/xau-sweep-ifvg`; production `main` is untouched. No orders are placed.

Run:
`pip install -r xau_sweep_ifvg/requirements.txt && python xau_sweep_ifvg/bos_sweep_fvg.py --days 60`

Data: Kraken Futures public `PF_XAUUSD` 5m trade candles. Signals are evaluated on closed M15 bars; entries are next available M5 open after the retest bar closes.

Rules:
- BOS arms the opposite-side reversal scenario.
- Liquidity grab is a wick beyond a confirmed recent swing followed by a close back through the level.
- A displacement candle and three-candle FVG are required.
- Supply/demand zone is the last opposite-colour candle overlapping the FVG.
- Entry is the first retest of the overlap zone; stop is beyond the sweep extreme; target is configurable R multiple (default 2R).
- Long and short rules are mirrored.

Provisional assumptions not specified in the picture: 2R target, 1% maximum stop distance, 0.05% fee and 0.02% slippage per side, 24h time exit. Same-bar SL/TP resolves to SL; one position at a time. Research only, not financial advice.
