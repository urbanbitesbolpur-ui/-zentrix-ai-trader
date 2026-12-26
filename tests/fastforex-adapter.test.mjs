import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeFastForexOhlc,
  aggregateFastForexCandles,
  fastForexFetchPlan,
} from "../supabase/functions/zentrix-price-sync/fastforex-adapter.js";

test("normalizes valid closed FastForex BID candles and rejects malformed OHLC", () => {
  const result = normalizeFastForexOhlc({
    results: [
      { dtm: "2026-01-01T00:00:00Z", o: 1.1, h: 1.3, l: 1.0, c: 1.2 },
      { dtm: "2026-01-01T00:01:00Z", o: 1.2, h: 1.25, l: 1.15, c: 1.22 },
      { dtm: "2026-01-01T00:02:00Z", o: 1.2, h: 1.1, l: 1.0, c: 1.05 },
    ],
  }, "1m", Date.parse("2026-01-01T00:03:00Z"));
  assert.equal(result.candles.length, 2);
  assert.equal(result.rejected, 1);
  assert.equal(result.candles[0].o, 1.1);
  assert.equal(result.candles[0].timezone, "UTC · fastFOREX BID OHLC");
});

test("does not promote an unfinished FastForex candle to closed history", () => {
  const result = normalizeFastForexOhlc({
    results: [{ dtm: "2026-01-01T00:00:00Z", o: 100, h: 102, l: 99, c: 101 }],
  }, "1m", Date.parse("2026-01-01T00:00:30Z"));
  assert.equal(result.candles.length, 0);
});

test("aggregates only complete contiguous 5m candles", () => {
  const base = Array.from({ length: 5 }, (_, i) => ({
    openTime: i * 60_000,
    closeTime: (i + 1) * 60_000,
    o: 100 + i,
    h: 110 + i,
    l: 90 - i,
    c: 101 + i,
  }));
  const result = aggregateFastForexCandles(base, "5m", 600_000);
  assert.equal(result.length, 1);
  assert.deepEqual(
    { open: result[0].o, high: result[0].h, low: result[0].l, close: result[0].c },
    { open: 100, high: 114, low: 86, close: 105 },
  );
  assert.equal(aggregateFastForexCandles(base.slice(1), "5m", 600_000).length, 0);
});

test("fetch plan provides enough native bars for all requested Zentrix timeframes", () => {
  assert.deepEqual(fastForexFetchPlan(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]), {
    minute: 1800, hour: 240, day: 100,
  });
  assert.deepEqual(fastForexFetchPlan(["1m", "1h"]), {
    minute: 250, hour: 200, day: 0,
  });
});
