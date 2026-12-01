# M15 Sweep → M1 CHoCH → M1 FVG → M5 Order Block research
Independent research engine. Does not import into or deploy to the live Cloudflare Worker.

## Rules implemented
1. M15 liquidity sweep: confirmed pivot high/low is wicked through, then the same M15 candle closes back across the level.
2. After that M15 candle closes, wait on M1 for CHoCH: a close through the latest confirmed opposing M1 swing.
3. After CHoCH, wait for a three-candle M1 FVG (bullish: current low > high two candles earlier; bearish: current high < low two candles earlier).
4. Entry is the 50% midpoint of that FVG. Stop is beyond the M15 sweep extreme. Target is the first confirmed opposing M5 order block in the trade direction. An M5 OB is operationalized as the last opposite-colour candle before a later M5 close breaks its far edge.

## Explicit operational assumptions (not extra trading filters)
- Swing points use 2 candles on each side and are not available until the right-side candles close.
- LONG sweep: wick below a confirmed M15 swing low and close above it. SHORT is the exact inverse.
- CHoCH is a close beyond the latest confirmed M1 swing high (LONG) or low (SHORT).
- FVG is the standard three-candle imbalance; no minimum size filter.
- FVG entry is midpoint (50%); this is a neutral executable interpretation because the request did not specify a position inside the zone.
- Stop is at the sweep extreme (no added ATR/percentage buffer).
- Target uses the first M5 opposing OB confirmed after the FVG; its near edge is the target.
- If stop and target are touched in one M1 candle, stop is assumed first. Entry cannot fill before the candle after FVG confirmation.
- Fees/slippage are accounted for in net R; defaults are 5 bps fee and 2 bps slippage per side, configurable in runner.
- No EMA, RSI, volume, trend, session, minimum-RR, or other discretionary filters are added.

## Data and limitations
Kraken Futures candles only. The initial runner uses currently tradeable PF_* USD contracts, which is survivorship-biased and not a historical volume-ranked universe. Missing candle intervals are reported. Do not interpret smoke-test output as proof of profitability.
