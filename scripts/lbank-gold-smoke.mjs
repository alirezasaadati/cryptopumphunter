const URL = "https://openapi.lbank.com/api/v3/market/kline";
for (const timeframe of ["2h", "4h"]) {
  const timestampNs = (BigInt(Date.now()) * 1_000_000n).toString();
  const response = await fetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json", "ex-timestamp": timestampNs },
    body: JSON.stringify({
      category: "linear", symbol: "XAUTUSDT", interval: timeframe,
      type: "mark", limit: 3
    }),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`LBank ${timeframe} smoke test HTTP ${response.status}`);
  const payload = await response.json();
  if (Number(payload?.code) !== 200 || !Array.isArray(payload?.data?.list) ||
      payload.data.list.length < 2) {
    throw new Error(`LBank ${timeframe} XAUTUSDT Mark Price candles are unavailable.`);
  }
  console.log(JSON.stringify({
    exchange: "LBank", symbol: "XAUTUSDT", timeframe,
    marketData: "OK", candlesReturned: payload.data.list.length,
    newestCandle: payload.data.list.map(x => Number(x.timestamp)).sort((a, b) => b - a)[0]
  }));
}
