import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveProviderRoute,
  normalizeBinanceKlines,
  normalizeOkxCandles,
  buildBinanceKlineStreamUrl,
} from "../provider-router.js";

test("resolveProviderRoute routes crypto to Binance and FX/metals to FastForex; unsupported ETFs are rejected", () => {
  const btc = resolveProviderRoute("BTCUSD");
  assert.equal(btc.assetClass, "crypto");
  assert.equal(btc.primaryProvider, "Binance");
  assert.equal(btc.providerSymbols.binance, "BTCUSDT");
  assert.equal(btc.providerSymbols.okx, "BTC-USDT");
  assert.equal(btc.browserDirectRest, true);
  assert.equal(btc.browserDirectWs, true);

  const eth = resolveProviderRoute("ETHUSD");
  assert.equal(eth.providerSymbols.binance, "ETHUSDT");

  const xau = resolveProviderRoute("XAUUSD");
  assert.equal(xau.assetClass, "metal");
  assert.equal(xau.browserDirectRest, false);
  assert.equal(xau.primaryProvider, "fastFOREX");
  assert.equal(xau.providerSymbols.fastforex, "XAUUSD");
  assert.equal(xau.providerSymbols.binance, undefined, "must NEVER silently route XAUUSD to PAXGUSDT");

  const eur = resolveProviderRoute("EURUSD");
  assert.equal(eur.assetClass, "forex");
  assert.equal(eur.primaryProvider, "fastFOREX");
  assert.equal(eur.providerSymbols.fastforex, "EURUSD");
  assert.equal(eur.providerSymbols.binance, undefined);

  assert.equal(resolveProviderRoute("QQQ"), null, "FastForex does not provide ETF OHLC candles; do not invent a replacement feed.");
});

test("normalizeBinanceKlines separates closed vs forming candles and rejects bad OHLC", () => {
  const nowMs = 1_766_800_120_000;
  const raw = [
    [1_766_800_000_000, "95000", "95100", "94900", "95050", "12.5", 1_766_800_059_999], // closed
    [1_766_800_060_000, "95050", "95200", "95040", "95180", "3.2", 1_766_800_119_999],  // closed
    [1_766_800_120_000, "95180", "95250", "95150", "95220", "0.9", 1_766_800_179_999],  // forming (closeTime > nowMs)
    [1_766_799_940_000, "95000", "94000", "94900", "94950", "1.0", 1_766_799_999_999],  // invalid high < open
  ];
  const res = normalizeBinanceKlines(raw, "1m", nowMs);
  assert.equal(res.closedCandles.length, 2);
  assert.equal(res.formingCandle.closed, false);
  assert.equal(res.formingCandle.close, 95220);
  assert.equal(res.rejected, 1);
  assert.equal(res.closedCandles[0].volume, 12.5);
});

test("normalizeOkxCandles respects explicit confirm flag (1=closed, 0=forming)", () => {
  const payload = {
    code: "0",
    data: [
      ["1766800120000", "95180", "95250", "95150", "95220", "2.1", "0", "0", "0"], // forming
      ["1766800060000", "95050", "95200", "95040", "95180", "8.4", "0", "0", "1"], // closed
    ],
  };
  const res = normalizeOkxCandles(payload, "1m");
  assert.equal(res.closedCandles.length, 1);
  assert.equal(res.closedCandles[0].close, 95180);
  assert.equal(res.formingCandle.closed, false);
  assert.equal(res.formingCandle.close, 95220);
});

test("buildBinanceKlineStreamUrl returns valid public WS stream URL for crypto only", () => {
  assert.equal(
    buildBinanceKlineStreamUrl("BTCUSD", "15m"),
    "wss://data-stream.binance.vision/ws/btcusdt@kline_15m"
  );
  assert.equal(buildBinanceKlineStreamUrl("XAUUSD", "15m"), null);
  assert.equal(buildBinanceKlineStreamUrl("EURUSD", "1h"), null);
});
