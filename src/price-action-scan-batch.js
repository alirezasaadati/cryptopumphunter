// Deterministic rolling batches for the five-minute scheduled Price Action scan.
export function selectPriceActionBatch(universe, now = Date.now(), options = {}) {
  const batchSize = Number.isInteger(options.batchSize) && options.batchSize > 0
    ? options.batchSize : 10;
  const cadenceMs = Number.isFinite(options.cadenceMs) && options.cadenceMs > 0
    ? options.cadenceMs : 5 * 60 * 1000;
  const items = Array.isArray(universe) ? universe : [];
  const batchCount = Math.max(1, Math.ceil(items.length / batchSize));
  const tick = Math.floor(Number(now) / cadenceMs);
  const batchIndex = ((tick % batchCount) + batchCount) % batchCount;
  const start = batchIndex * batchSize;
  return {
    selected: items.slice(start, start + batchSize),
    batchIndex,
    batchCount,
    candidateCount: items.length
  };
}
