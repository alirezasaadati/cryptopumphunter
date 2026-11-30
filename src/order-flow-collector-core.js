export function selectPerpetualUniverse(tickers, limit = 25) {
  if (!Array.isArray(tickers)) throw new TypeError("tickers must be an array");
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  return tickers
    .filter(t => String(t.tag || "").toLowerCase() === "perpetual" &&
      t.symbol && t.suspended !== true && t.postOnly !== true &&
      Number.isFinite(Number(t.volumeQuote)) && Number(t.volumeQuote) > 0)
    .map(t => ({ symbol: String(t.symbol), quoteVolume24h: Number(t.volumeQuote) }))
    .sort((a, b) => b.quoteVolume24h - a.quoteVolume24h)
    .slice(0, limit);
}

export function normalizeExecutionEvents(elements, symbol) {
  if (!Array.isArray(elements)) throw new TypeError("elements must be an array");
  return elements.map((element, index) => {
    const execution = element?.event?.Execution?.execution;
    if (!execution) throw new TypeError(`elements[${index}] is not an Execution event`);
    const price = Number(execution.price);
    const quoteVolume = Number(execution.usdValue);
    const aggressorSide = String(execution.takerOrder?.direction || "").toLowerCase();
    const timestamp = Number(execution.timestamp ?? element.timestamp);
    const executionUid = execution.uid || element.uid;
    if (!Number.isFinite(price) || price <= 0) throw new TypeError(`elements[${index}] has invalid price`);
    if (!Number.isFinite(quoteVolume) || quoteVolume <= 0) throw new TypeError(`elements[${index}] has invalid usdValue`);
    if (!["buy", "sell"].includes(aggressorSide)) throw new TypeError(`elements[${index}] has invalid taker direction`);
    if (!Number.isFinite(timestamp)) throw new TypeError(`elements[${index}] has invalid timestamp`);
    if (!executionUid) throw new TypeError(`elements[${index}] is missing uid`);
    return { symbol, timestamp, price, quoteVolume, aggressorSide, executionUid: String(executionUid), raw: element };
  }).sort((a, b) => a.timestamp - b.timestamp || a.executionUid.localeCompare(b.executionUid));
}

export function nextExecutionCursor({ since, continuationToken, rows, now = Date.now() }) {
  if (continuationToken) return { since, continuationToken };
  const lastTimestamp = rows.reduce((max, row) => Math.max(max, row.timestamp), 0);
  return { since: Math.max(0, (lastTimestamp || now) - 1000), continuationToken: null };
}

export function executionsToNdjson(rows) {
  return rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");
}
