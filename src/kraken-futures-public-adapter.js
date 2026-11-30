/**
 * Kraken Futures public market-data adapter.
 *
 * Read-only: no authentication, orders, Telegram or production-bot hooks.
 * API base: https://futures.kraken.com/derivatives/api/v3
 */
const DEFAULT_BASE_URL = "https://futures.kraken.com/derivatives/api/v3";

function positiveNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new TypeError(`${label} must be a positive finite number`);
  }
  return number;
}

export class KrakenFuturesPublicAdapter {
  constructor({ fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE_URL } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
  }

  async getJson(path, params = {}) {
    const url = new URL(`${this.baseUrl}/${String(path).replace(/^\//, "")}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    const response = await this.fetchImpl(url.toString(), { method: "GET", headers: { accept: "application/json" } });
    if (!response || !response.ok) {
      throw new Error(`Kraken Futures HTTP error: ${response?.status ?? "no response"}`);
    }
    const payload = await response.json();
    if (Array.isArray(payload?.error) ? payload.error.length > 0 : Boolean(payload?.error)) throw new Error(`Kraken Futures API error: ${JSON.stringify(payload.error)}`);
    if (payload?.result && payload.result !== "success") {
      throw new Error(`Kraken Futures API result: ${String(payload.result)}`);
    }
    return payload;
  }

  async getTickers() {
    const payload = await this.getJson("tickers");
    if (!Array.isArray(payload.tickers)) throw new TypeError("Kraken tickers response is missing tickers[]");
    return payload.tickers;
  }

  async getInstruments() {
    const payload = await this.getJson("instruments");
    if (!Array.isArray(payload.instruments)) throw new TypeError("Kraken instruments response is missing instruments[]");
    return payload.instruments;
  }

  /**
   * Selects live perpetual futures dynamically by 24h quote turnover.
   * The exchange's tag and suspended flag are authoritative; indices and
   * non-perpetual dated contracts are excluded.
   */
  async getDynamicPerpetualUniverse({ limit = 30, minQuoteVolume = 0, includePostOnly = false } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    if (!Number.isFinite(Number(minQuoteVolume)) || Number(minQuoteVolume) < 0) {
      throw new RangeError("minQuoteVolume must be zero or a positive finite number");
    }
    const tickers = await this.getTickers();
    return tickers
      .filter(ticker =>
        String(ticker.tag || "").toLowerCase() === "perpetual" &&
        ticker.symbol &&
        ticker.suspended !== true &&
        (includePostOnly || ticker.postOnly !== true) &&
        Number.isFinite(Number(ticker.volumeQuote)) &&
        Number(ticker.volumeQuote) >= Number(minQuoteVolume)
      )
      .map(ticker => ({
        symbol: String(ticker.symbol),
        pair: ticker.pair ?? null,
        quoteVolume24h: Number(ticker.volumeQuote),
        baseVolume24h: Number.isFinite(Number(ticker.vol24h)) ? Number(ticker.vol24h) : null,
        last: Number.isFinite(Number(ticker.last)) ? Number(ticker.last) : null,
        markPrice: Number.isFinite(Number(ticker.markPrice)) ? Number(ticker.markPrice) : null,
        fundingRate: Number.isFinite(Number(ticker.fundingRate)) ? Number(ticker.fundingRate) : null,
        openInterest: Number.isFinite(Number(ticker.openInterest)) ? Number(ticker.openInterest) : null,
        lastTime: ticker.lastTime ?? null
      }))
      .sort((a, b) => b.quoteVolume24h - a.quoteVolume24h)
      .slice(0, limit);
  }

  /**
   * Kraken's public history endpoint returns at most 100 records per response
   * and only covers up to the previous 7 days (or since a trading-engine restart).
   * lastTime is passed through as Kraken's documented query parameter.
   */
  async getTradeHistory({ symbol, lastTime } = {}) {
    if (!symbol) throw new TypeError("symbol is required");
    const payload = await this.getJson("history", { symbol, lastTime });
    if (!Array.isArray(payload.history)) throw new TypeError("Kraken history response is missing history[]");
    return payload.history;
  }

  /**
   * Normalize Kraken fills for order-flow calculations.
   * Pass the verified base-asset quantity per reported size unit from the
   * instrument specification. No multiplier is guessed by this adapter.
   */
  /**
   * Read-only execution tape with maker/taker order directions.
   * Taker direction is the aggressor side; unlike history[].side this is
   * explicitly sourced from the taker order in the public execution event.
   */
  async getPublicExecutionEvents({ tradeable, since, before, sort = "asc", count = 1000, continuationToken } = {}) {
    if (!tradeable) throw new TypeError("tradeable is required");
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw new RangeError("count must be an integer from 1 to 1000");
    if (!["asc", "desc"].includes(sort)) throw new TypeError("sort must be asc or desc");
    const url = new URL(`https://futures.kraken.com/api/history/v3/market/${encodeURIComponent(tradeable)}/executions`);
    for (const [key, value] of Object.entries({ since, before, sort, count, continuation_token: continuationToken })) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    const response = await this.fetchImpl(url.toString(), { method: "GET", headers: { accept: "application/json" } });
    if (!response || !response.ok) throw new Error(`Kraken Futures execution history HTTP error: ${response?.status ?? "no response"}`);
    const payload = await response.json();
    if (!Array.isArray(payload?.elements)) throw new TypeError("Kraken public executions response is missing elements[]");
    const headerToken = response.headers?.get?.("Next-Continuation-Token");
    return { elements: payload.elements, continuationToken: headerToken || payload.continuationToken || null };
  }

  /**
   * Convert public execution events into quote-notional order flow.
   * Taker direction identifies aggressor side; usdValue is used directly as
   * quote notional, avoiding an unverified base-asset contract multiplier.
   */
  normalizePublicExecutionEvents(elements) {
    if (!Array.isArray(elements)) throw new TypeError("elements must be an array");
    return elements.map((element, index) => {
      const execution = element?.event?.Execution?.execution;
      if (!execution) throw new TypeError(`elements[${index}] is not an Execution event`);
      const price = positiveNumber(execution.price, `elements[${index}].execution.price`);
      const quoteVolume = positiveNumber(execution.usdValue, `elements[${index}].execution.usdValue`);
      const direction = String(execution.takerOrder?.direction || "").toLowerCase();
      if (direction !== "buy" && direction !== "sell") throw new TypeError(`elements[${index}].execution.takerOrder.direction must be Buy or Sell`);
      const timestamp = Number(execution.timestamp ?? element.timestamp);
      if (!Number.isFinite(timestamp)) throw new TypeError(`elements[${index}].execution.timestamp must be milliseconds`);
      const uid = execution.uid || element.uid;
      if (!uid) throw new TypeError(`elements[${index}] is missing execution uid`);
      return { timestamp, price, quoteVolume, aggressorSide: direction, executionUid: String(uid) };
    }).sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Legacy history fill normalization only. The API does not define `side`
   * as taker/aggressor direction, so the result is intentionally `reportedSide`
   * and must never be fed into Delta Profile as an aggressor classification.
   */
  normalizeFills(fills, { baseQuantityMultiplier } = {}) {
    if (!Array.isArray(fills)) throw new TypeError("fills must be an array");
    const multiplier = positiveNumber(baseQuantityMultiplier, "baseQuantityMultiplier");
    return fills
      .filter(fill => String(fill.type || "fill").toLowerCase() === "fill")
      .map((fill, index) => {
        const price = positiveNumber(fill.price, `fills[${index}].price`);
        const size = positiveNumber(fill.size, `fills[${index}].size`);
        const reportedSide = String(fill.side || "").toLowerCase();
        if (reportedSide !== "buy" && reportedSide !== "sell") {
          throw new TypeError(`fills[${index}].side must be buy or sell`);
        }
        const timestamp = Date.parse(fill.time);
        if (!Number.isFinite(timestamp)) throw new TypeError(`fills[${index}].time must be a valid date`);
        return { timestamp, price, quantity: size * multiplier, reportedSide };
      })
      .sort((a, b) => a.timestamp - b.timestamp);
  }
}

export { DEFAULT_BASE_URL };
