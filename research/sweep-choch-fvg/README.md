# M15 Sweep → M1 CHoCH → M1 FVG → M5 Order Block research
Independent research engine. Does not import into or deploy to the live Cloudflare Worker.

## Rules implemented
1. M15 liquidity sweep: a previously confirmed pivot high/low is wicked through, then the same M15 candle closes back across the level.
2. After that M15 candle closes, wait on M1 for CHoCH: a close through the latest M1 swing that was already confirmed before the CHoCH candle.
3. After CHoCH, wait for a three-candle M1 FVG (bullish: current low > high two candles earlier; bearish: current high < low two candles earlier).
4. Entry is the 50% midpoint of that FVG. Stop is at the M15 sweep extreme. Target is the nearest opposing M5 OB boundary in the trade direction, among OBs already confirmed by the FVG close.

## Operational definitions (not extra discretionary filters)
- Swing points use 2 candles on each side; a pivot is unavailable until both right-side candles have closed.
- LONG sweep: wick below a confirmed M15 swing low and close above it. SHORT is the inverse. A candle sweeping both sides is ignored because direction is ambiguous.
- CHoCH is a close beyond the latest already-confirmed M1 swing high (LONG) or low (SHORT).
- FVG is the standard three-candle imbalance; no minimum size filter.
- FVG entry is midpoint (50%); no fill is allowed before the candle after FVG confirmation.
- Stop is at the sweep extreme; no ATR/percentage buffer.
- Bullish OB: last bearish M5 candle before a later M5 close breaks an already-confirmed M5 swing high. Bearish OB: last bullish M5 candle before a later M5 close breaks an already-confirmed M5 swing low. The target is the near edge first encountered from entry (bearish OB low for LONG; bullish OB high for SHORT).
- The OB candle and its M5 structure-break confirmation candle must both have fully closed no later than the M1 FVG candle close, preventing future-data leakage.
- If entry and stop occur in one M1 candle, stop is assumed. A target cannot be credited in the entry candle because intrabar order is unknown.
- Only one position per symbol may be open at a time; later setups are skipped while a prior trade is active.
- Fees/slippage defaults: 5 bps fee and 2 bps slippage per side. These are configurable and are assumptions, not exchange-specific guarantees.
- No EMA, RSI, volume, trend, session, minimum-RR, or other signal filters are added.

## Universe and data
- Kraken Futures PF_* USD perpetuals are ranked by current 24h quote volume (volumeQuote; fallback vol24h × last price). This is a current liquidity ranking, not a historical point-in-time universe, so survivorship/universe bias remains.
- Missing candle intervals are reported and the affected symbol is excluded from the backtest, preventing signals from being inferred across data gaps. Candle pagination fails loudly rather than silently truncating long histories.
- Backtest reports are research estimates, not evidence of future profitability.
