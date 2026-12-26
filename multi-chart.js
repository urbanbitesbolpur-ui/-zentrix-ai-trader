/**
 * ZENTRIX AI Trading — Real Four-Chart Multi-Timeframe Grid Manager
 *
 * Manages 4 independent, interactive Lightweight Charts panels with:
 *   - Independent symbol & timeframe selectors per panel
 *   - Synchronized symbol mode (optional MTF comparison)
 *   - Synchronized crosshair & time-scale navigation (optional)
 *   - Active-panel selection binding seamlessly to AI chat & cursor context
 *   - Independent coordinate-locked AI overlay canvas per panel
 *   - Real Supabase market_data loading + live tick fan-out (never fabricated)
 */

import {
  TIMEFRAME_SECONDS,
  analyzeTimeframe,
  formatPrice,
} from "./analysis-engine.js";
import { validateClosedCandles, buildMarketDataSnapshot } from "./market-data-contract.js";
import { resolveProviderRoute, fetchBinanceCandles } from "./provider-router.js";
import { renderOverlays, DEFAULT_ENABLED_LAYERS } from "./drawing-engine.js";

const DEFAULT_PANEL_TFS = ["15m", "1h", "4h", "1d"];
const ALL_TFS = [
  { v: "1m", l: "1m" },
  { v: "5m", l: "5m" },
  { v: "15m", l: "15m" },
  { v: "30m", l: "30m" },
  { v: "1h", l: "1H" },
  { v: "4h", l: "4H" },
  { v: "1d", l: "1D" },
];

function kolkataShort(time) {
  const ms = typeof time === "number" ? time * 1000 : NaN;
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

export function createMultiChartManager({
  container,
  supabase,
  getSymbolOptions,
  getInitialSymbol,
  getEnabledLayers,
  onActiveChange,
  onCursorUpdate,
  onFocusSingle,
}) {
  let active = false;
  let activeIndex = 0;
  let syncSymbol = true;
  let syncCrosshair = true;
  let syncingCrosshair = false;
  let syncingTime = false;
  let overlaysVisible = true;
  let resizeObserver = null;
  let destroyed = false;

  const panels = DEFAULT_PANEL_TFS.map((tf, index) => ({
    index,
    symbol: getInitialSymbol?.() || "XAUUSD",
    timeframe: tf,
    el: null,
    chartHost: null,
    canvas: null,
    ctx: null,
    canvasKey: "",
    chart: null,
    series: null,
    bars: [],
    barTimes: [],
    snapshot: null,
    loadGeneration: 0,
    provider: "Twelve Data",
    freshness: "WAITING",
    analysis: null,
    liveCandle: null,
    lastPrice: null,
    lastTime: null,
    cursor: null,
    priceEl: null,
    statusEl: null,
    cursorEl: null,
    symbolSelect: null,
    tfSelect: null,
    emptyEl: null,
  }));

  function buildPanelDom(panel) {
    const card = document.createElement("div");
    card.className = "mc-panel" + (panel.index === activeIndex ? " is-active" : "");
    card.dataset.panelIndex = String(panel.index);

    const head = document.createElement("div");
    head.className = "mc-head";

    const symSelect = document.createElement("select");
    symSelect.className = "mc-select";
    symSelect.setAttribute("aria-label", `Panel ${panel.index + 1} symbol`);
    for (const opt of getSymbolOptions()) {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.value === panel.symbol) o.selected = true;
      symSelect.appendChild(o);
    }

    const tfSelect = document.createElement("select");
    tfSelect.className = "mc-select mc-tf-select";
    tfSelect.setAttribute("aria-label", `Panel ${panel.index + 1} timeframe`);
    for (const tf of ALL_TFS) {
      const o = document.createElement("option");
      o.value = tf.v;
      o.textContent = tf.l;
      if (tf.v === panel.timeframe) o.selected = true;
      tfSelect.appendChild(o);
    }

    const priceEl = document.createElement("span");
    priceEl.className = "mc-price";
    priceEl.textContent = "—";

    const statusEl = document.createElement("span");
    statusEl.className = "mc-badge muted";
    statusEl.textContent = "WAIT";

    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "mc-icon-btn";
    focusBtn.title = "Open in single-chart view";
    focusBtn.textContent = "⤢";
    focusBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onFocusSingle?.({ symbol: panel.symbol, timeframe: panel.timeframe });
    });

    head.append(symSelect, tfSelect, priceEl, statusEl, focusBtn);

    const cursorEl = document.createElement("div");
    cursorEl.className = "mc-cursor-bar";
    cursorEl.textContent = "Hover chart to inspect OHLC & cursor price";

    const host = document.createElement("div");
    host.className = "mc-chart-host";

    const empty = document.createElement("div");
    empty.className = "mc-empty";
    empty.textContent = "Loading candles…";
    host.appendChild(empty);

    const canvas = document.createElement("canvas");
    canvas.className = "mc-overlay-canvas";
    host.appendChild(canvas);

    card.append(head, cursorEl, host);

    card.addEventListener("pointerdown", () => setActiveIndex(panel.index));
    symSelect.addEventListener("change", () => {
      const nextSym = symSelect.value;
      if (syncSymbol) {
        setAllSymbols(nextSym);
      } else {
        panel.symbol = nextSym;
        panel.liveCandle = null;
        loadPanel(panel);
      }
      setActiveIndex(panel.index, true);
    });
    tfSelect.addEventListener("change", () => {
      panel.timeframe = tfSelect.value;
      panel.liveCandle = null;
      loadPanel(panel);
      setActiveIndex(panel.index, true);
    });

    panel.el = card;
    panel.chartHost = host;
    panel.canvas = canvas;
    panel.ctx = canvas.getContext("2d");
    panel.priceEl = priceEl;
    panel.statusEl = statusEl;
    panel.cursorEl = cursorEl;
    panel.symbolSelect = symSelect;
    panel.tfSelect = tfSelect;
    panel.emptyEl = empty;

    return card;
  }

  function initPanelChart(panel) {
    if (panel.chart || !window.LightweightCharts || !panel.chartHost) return;
    const w = Math.max(120, panel.chartHost.clientWidth);
    const h = Math.max(160, panel.chartHost.clientHeight);
    const chart = window.LightweightCharts.createChart(panel.chartHost, {
      width: w,
      height: h,
      layout: {
        background: { type: "solid", color: "#070c09" },
        textColor: "#8ea395",
        fontFamily: "DM Mono, monospace",
        fontSize: 9.5,
      },
      grid: {
        vertLines: { color: "#121f17", style: 1 },
        horzLines: { color: "#121f17", style: 1 },
      },
      rightPriceScale: {
        borderColor: "#243829",
        autoScale: true,
        scaleMargins: { top: 0.1, bottom: 0.12 },
      },
      timeScale: {
        borderColor: "#243829",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        barSpacing: 6.5,
        minBarSpacing: 2.5,
        tickMarkFormatter: (t) => kolkataShort(t),
      },
      localization: {
        timeFormatter: (t) => kolkataShort(t),
      },
      crosshair: {
        mode: 0,
        vertLine: { color: "#68b87e88", width: 1, style: 2, labelBackgroundColor: "#14261a" },
        horzLine: { color: "#68b87e88", width: 1, style: 2, labelBackgroundColor: "#14261a" },
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    });

    const series = chart.addCandlestickSeries({
      upColor: "#8be09e",
      downColor: "#e68587",
      borderUpColor: "#8be09e",
      borderDownColor: "#e68587",
      wickUpColor: "#8be09e",
      wickDownColor: "#e68587",
      lastValueVisible: true,
      priceLineVisible: true,
      priceLineColor: "#8be09e55",
    });

    panel.chart = chart;
    panel.series = series;

    chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
      renderPanelOverlays(panel);
      if (!syncCrosshair || syncingTime || panel.index !== activeIndex) return;
      const range = chart.timeScale().getVisibleRange();
      if (!range) return;
      const srcSpan = Number(range.to) - Number(range.from);
      if (!Number.isFinite(srcSpan) || srcSpan <= 0) return;
      syncingTime = true;
      for (const sib of panels) {
        if (sib.index === panel.index || !sib.chart || !sib.barTimes.length) continue;
        try {
          const sibStep = TIMEFRAME_SECONDS[sib.timeframe] ?? 60;
          const visibleBarsOnSib = srcSpan / sibStep;
          // Do not crush a higher-timeframe sibling down to <6 candles when panning a fast chart
          if (visibleBarsOnSib < 6) continue;
          if (range.from < sib.barTimes.at(-1) && range.to > sib.barTimes[0]) {
            sib.chart.timeScale().setVisibleRange({
              from: Math.max(sib.barTimes[0], range.from),
              to: Math.min(sib.barTimes.at(-1), range.to),
            });
          }
        } catch (_) {}
      }
      syncingTime = false;
    });

    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.point || param.point.x < 0 || param.point.y < 0) {
        if (panel.index === activeIndex) {
          panel.cursor = null;
          onCursorUpdate?.(null);
        }
        return;
      }
      const price = series.coordinateToPrice(param.point.y);
      const t = typeof param.time === "number" ? param.time : null;
      const bar = param.seriesData?.get(series) || null;
      if (Number.isFinite(price)) {
        const parts = [];
        if (bar) {
          parts.push(`O ${formatPrice(bar.open)}`, `H ${formatPrice(bar.high)}`, `L ${formatPrice(bar.low)}`, `C ${formatPrice(bar.close)}`);
        }
        parts.push(`Cursor ${formatPrice(price)}`);
        if (t) parts.push(kolkataShort(t) + " IST");
        panel.cursorEl.textContent = parts.join(" · ");
        panel.cursor = {
          symbol: panel.symbol,
          timeframe: panel.timeframe,
          price: Number(price),
          time: t,
          candle: bar ? { open: bar.open, high: bar.high, low: bar.low, close: bar.close } : null,
          source: "panel-" + (panel.index + 1),
        };
        if (panel.index === activeIndex) {
          onCursorUpdate?.(panel.cursor);
        }
      }

      if (syncCrosshair && !syncingCrosshair && t !== null) {
        syncingCrosshair = true;
        for (const sib of panels) {
          if (sib.index === panel.index || !sib.chart || !sib.series || !sib.barTimes.length) continue;
          try {
            // Find nearest bar time in sibling timeframe
            let nearest = sib.barTimes[0];
            for (const bt of sib.barTimes) {
              if (bt <= t) nearest = bt;
              else break;
            }
            const barData = sib.bars.find((b) => b.time === nearest);
            if (barData) {
              sib.chart.setCrosshairPosition(barData.close, nearest, sib.series);
            }
          } catch (_) {}
        }
        syncingCrosshair = false;
      }
    });
  }

  function renderPanelOverlays(panel) {
    if (!panel.ctx || !panel.canvas || !panel.chart || !panel.series || !panel.chartHost) return;
    const w = panel.chartHost.clientWidth;
    const h = panel.chartHost.clientHeight;
    if (w < 10 || h < 10) return;
    const dpr = window.devicePixelRatio || 1;
    const key = `${w}x${h}@${dpr}`;
    if (panel.canvasKey !== key) {
      panel.canvas.width = Math.round(w * dpr);
      panel.canvas.height = Math.round(h * dpr);
      panel.canvas.style.width = w + "px";
      panel.canvas.style.height = h + "px";
      panel.canvasKey = key;
    }
    const layers = getEnabledLayers ? getEnabledLayers() : DEFAULT_ENABLED_LAYERS;
    const aiDrawings = overlaysVisible && panel.analysis?.drawings ? panel.analysis.drawings : [];
    renderOverlays({
      ctx: panel.ctx,
      width: w,
      height: h,
      dpr,
      chart: panel.chart,
      series: panel.series,
      barTimes: panel.barTimes,
      stepSeconds: TIMEFRAME_SECONDS[panel.timeframe] ?? 60,
      aiDrawings,
      enabledLayers: layers,
      overlaysEnabled: overlaysVisible,
    });
  }

  async function loadPanel(panel) {
    if (!active || destroyed) return;
    const reqGen = ++panel.loadGeneration;
    const reqSymbol = panel.symbol;
    const reqTf = panel.timeframe;
    initPanelChart(panel);
    if (!panel.series) return;
    panel.emptyEl.style.display = "grid";
    panel.emptyEl.textContent = `Loading ${reqSymbol} ${reqTf}…`;
    panel.statusEl.textContent = "SYNC";
    panel.statusEl.className = "mc-badge muted";

    try {
      const route = resolveProviderRoute(reqSymbol);
      if (route?.browserDirectRest && route.primaryProvider === "Binance") {
        const binRes = await fetchBinanceCandles(reqSymbol, reqTf, 250);
        if (reqGen !== panel.loadGeneration || panel.symbol !== reqSymbol || panel.timeframe !== reqTf || destroyed) return;
        if (!binRes.ok) {
          panel.provider = "Binance";
          panel.snapshot = null;
          panel.bars = [];
          panel.barTimes = [];
          panel.series.setData([]);
          panel.analysis = null;
          panel.lastPrice = null;
          panel.lastTime = null;
          panel.freshness = "BINANCE ERR";
          panel.priceEl.textContent = "—";
          panel.statusEl.textContent = "BINANCE ERR";
          panel.statusEl.className = "mc-badge bad";
          panel.statusEl.title = binRes.error || "Binance Public Vision unavailable";
          panel.emptyEl.style.display = "grid";
          panel.emptyEl.textContent = `Binance ${route.providerSymbols.binance} ${reqTf} unavailable (${binRes.error || "error"}). No Twelve Data BTC/USD substitution.`;
          renderPanelOverlays(panel);
          if (panel.index === activeIndex) onActiveChange?.(getActiveSnapshot());
          return;
        }
        panel.provider = "Binance";
        const snapshot = buildMarketDataSnapshot({
          symbol: reqSymbol,
          timeframe: reqTf,
          provider: "Binance",
          providerSymbol: binRes.providerSymbol,
          quoteBasis: binRes.quoteBasis,
          closedCandles: binRes.closedCandles,
          formingCandle: binRes.formingCandle,
          liveTick: null,
          rejectedCount: binRes.rejected,
        });
        panel.snapshot = snapshot;
        panel.bars = snapshot.closedCandles;
        panel.barTimes = snapshot.chartCandles.map((b) => b.time);
        panel.liveCandle = snapshot.formingCandle;
        panel.series.setData(snapshot.chartCandles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
        panel.chart.timeScale().fitContent();
        panel.emptyEl.style.display = "none";
        panel.lastPrice = snapshot.latestPrice;
        panel.lastTime = snapshot.latestCandleTime;
        panel.priceEl.textContent = formatPrice(snapshot.latestPrice);
        panel.freshness = "BINANCE " + snapshot.sourceStatus.toUpperCase();
        panel.statusEl.textContent = "BINANCE";
        panel.statusEl.title = `${binRes.providerSymbol} · ${binRes.quoteBasis}`;
        panel.statusEl.className = "mc-badge " + (snapshot.isFresh ? "good" : "warn");
        panel.analysis = analyzeTimeframe(snapshot.closedCandles, reqTf, { skipFreshness: false });
        renderPanelOverlays(panel);
        if (panel.index === activeIndex) onActiveChange?.(getActiveSnapshot());
        return;
      }
      const { data, error } = await supabase
        .from("market_data")
        .select("observed_at,open_price,high_price,low_price,close_price,quality_status,is_delayed,raw_metadata")
        .eq("instrument_symbol", reqSymbol)
        .eq("timeframe", reqTf)
        .order("observed_at", { ascending: false })
        .limit(350);

      // Ignore stale response if panel changed symbol/timeframe mid-flight
      if (reqGen !== panel.loadGeneration || panel.symbol !== reqSymbol || panel.timeframe !== reqTf || destroyed) return;
      if (error) throw error;
      const stored = data || [];
      const hasOanda = stored.some((r) => r.raw_metadata?.provider_name === "OANDA");
      panel.provider = hasOanda ? "OANDA" : "Twelve Data";
      const filtered = stored.filter((r) => (r.raw_metadata?.provider_name || "Twelve Data") === panel.provider);
      const { bars: valid, rejected, duplicatesRemoved } = validateClosedCandles(filtered, reqTf);

      const snapshot = buildMarketDataSnapshot({
        symbol: reqSymbol,
        timeframe: reqTf,
        provider: panel.provider,
        providerSymbol: route?.providerSymbols?.[panel.provider === "OANDA" ? "oanda" : "twelvedata"] || reqSymbol,
        quoteBasis: route?.quoteBasis || null,
        closedCandles: valid,
        formingCandle: null,
        rejectedCount: rejected.length,
        duplicatesRemoved,
      });
      panel.snapshot = snapshot;
      panel.bars = snapshot.closedCandles;
      panel.barTimes = snapshot.closedCandles.map((b) => b.time);

      if (!snapshot.barCount) {
        panel.series.setData([]);
        panel.analysis = null;
        panel.lastPrice = null;
        panel.lastTime = null;
        panel.freshness = "NO DATA";
        panel.priceEl.textContent = "—";
        panel.statusEl.textContent = "NO DATA";
        panel.statusEl.className = "mc-badge warn";
        panel.emptyEl.textContent = `No ${panel.provider} candles for ${reqSymbol} ${reqTf}`;
        renderPanelOverlays(panel);
        return;
      }

      panel.series.setData(snapshot.closedCandles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
      panel.chart.timeScale().fitContent();
      panel.emptyEl.style.display = "none";

      panel.lastPrice = snapshot.latestPrice;
      panel.lastTime = snapshot.latestCandleTime;
      panel.priceEl.textContent = formatPrice(snapshot.latestPrice);

      const freshState = snapshot.sourceStatus.toUpperCase();
      const shortProv = panel.provider === "OANDA" ? "OANDA" : "TWELVE DATA";
      panel.freshness = `${shortProv} ${freshState}`;
      panel.statusEl.textContent = `${shortProv} · ${freshState}`;
      panel.statusEl.title = `${panel.provider} · ${snapshot.providerSymbol}${snapshot.quoteBasis ? " · " + snapshot.quoteBasis : ""}${snapshot.lastClosedCandle ? " · last closed " + new Date(snapshot.lastClosedCandle.time * 1000).toISOString() : ""}`;
      panel.statusEl.className = "mc-badge " + (snapshot.isFresh ? "good" : snapshot.sourceStatus === "aging" ? "warn" : "bad");

      panel.analysis = analyzeTimeframe(snapshot.closedCandles, reqTf, { skipFreshness: false });
      renderPanelOverlays(panel);

      if (panel.index === activeIndex) {
        onActiveChange?.(getActiveSnapshot());
      }
    } catch (err) {
      if (reqGen !== panel.loadGeneration) return;
      panel.freshness = "ERROR";
      panel.statusEl.textContent = "ERR";
      panel.statusEl.className = "mc-badge bad";
      panel.emptyEl.style.display = "grid";
      panel.emptyEl.textContent = `Failed to load ${reqSymbol} ${reqTf}: ${err?.message || "Error"}`;
    }
  }

  function setActiveIndex(index, notify = true) {
    activeIndex = Math.max(0, Math.min(panels.length - 1, index));
    panels.forEach((p) => p.el?.classList.toggle("is-active", p.index === activeIndex));
    if (notify) onActiveChange?.(getActiveSnapshot());
  }

  function setAllSymbols(symbol) {
    panels.forEach((p) => {
      p.symbol = symbol;
      p.liveCandle = null;
      if (p.symbolSelect) p.symbolSelect.value = symbol;
      if (active) loadPanel(p);
    });
  }

  function getActiveSnapshot() {
    const p = panels[activeIndex];
    if (!p) return null;
    const vis = p.chart?.timeScale?.().getVisibleRange?.() || null;
    return {
      panelIndex: p.index,
      symbol: p.symbol,
      timeframe: p.timeframe,
      provider: p.provider,
      freshness: p.freshness,
      lastPrice: p.lastPrice,
      lastTime: p.lastTime,
      barCount: p.bars.length,
      bars: p.bars,
      snapshot: p.snapshot,
      visibleRange: vis,
      cursor: p.cursor,
      analysis: p.analysis,
    };
  }

  function ensureMounted() {
    if (!container || container.dataset.mcMounted === "1") return;
    container.innerHTML = "";
    panels.forEach((p) => container.appendChild(buildPanelDom(p)));
    container.dataset.mcMounted = "1";

    if ("ResizeObserver" in window) {
      resizeObserver = new ResizeObserver(() => {
        if (!active) return;
        for (const p of panels) {
          if (p.chart && p.chartHost && p.chartHost.clientWidth > 10 && p.chartHost.clientHeight > 10) {
            p.chart.applyOptions({ width: p.chartHost.clientWidth, height: p.chartHost.clientHeight });
            renderPanelOverlays(p);
          }
        }
      });
      resizeObserver.observe(container);
    }
  }

  function show(symbol) {
    active = true;
    ensureMounted();
    if (symbol && syncSymbol) {
      panels.forEach((p) => {
        p.symbol = symbol;
        if (p.symbolSelect) p.symbolSelect.value = symbol;
      });
    }
    requestAnimationFrame(() => {
      panels.forEach((p) => {
        initPanelChart(p);
        if (p.chart && p.chartHost && p.chartHost.clientWidth > 10) {
          p.chart.applyOptions({ width: p.chartHost.clientWidth, height: p.chartHost.clientHeight });
        }
        loadPanel(p);
      });
    });
  }

  function hide() {
    active = false;
  }

  function applyTick(tick) {
    if (!active || !tick || !tick.symbol || !Number.isFinite(Number(tick.price))) return;
    const price = Number(tick.price);
    const stamp = Number(tick.timestamp);
    const timeMs = stamp > 1e12 ? stamp : stamp * 1000;
    if (!Number.isFinite(timeMs) || timeMs <= 0) return;

    for (const p of panels) {
      if (p.symbol !== tick.symbol || !p.series || p.provider === "OANDA") continue;
      if (tick.provider && p.provider && String(tick.provider).toLowerCase() !== String(p.provider).toLowerCase()) continue;
      const step = TIMEFRAME_SECONDS[p.timeframe] ?? 60;
      const bucket = Math.floor(timeMs / 1000 / step) * step;
      const lastLoaded = p.barTimes.at(-1) ?? 0;
      if (bucket < lastLoaded) continue;
      if (!p.liveCandle || bucket > p.liveCandle.time) {
        p.liveCandle = { time: bucket, open: price, high: price, low: price, close: price, closed: false };
      } else {
        p.liveCandle.high = Math.max(p.liveCandle.high, price);
        p.liveCandle.low = Math.min(p.liveCandle.low, price);
        p.liveCandle.close = price;
        p.liveCandle.closed = false;
      }
      try {
        p.series.update({ time: p.liveCandle.time, open: p.liveCandle.open, high: p.liveCandle.high, low: p.liveCandle.low, close: p.liveCandle.close });
        if (!p.barTimes.length || bucket > p.barTimes.at(-1)) p.barTimes.push(bucket);
      } catch (_) {}
      p.snapshot = buildMarketDataSnapshot({
        symbol: p.symbol,
        timeframe: p.timeframe,
        provider: p.provider,
        providerSymbol: p.snapshot?.providerSymbol || null,
        quoteBasis: p.snapshot?.quoteBasis || null,
        closedCandles: p.bars,
        formingCandle: { ...p.liveCandle, partial: p.liveCandle.partial !== false },
        liveTick: { symbol: tick.symbol, price, receivedAtMs: Date.now() },
      });
      p.lastPrice = p.snapshot.latestPrice;
      p.lastTime = p.snapshot.latestCandleTime;
      p.priceEl.textContent = formatPrice(price);
      const provTag = p.provider === "Binance" ? "BINANCE" : p.provider === "OANDA" ? "OANDA" : "TWELVE DATA";
      p.statusEl.textContent = `LIVE · ${provTag}`;
      p.statusEl.title = `${p.provider} · ${p.snapshot?.providerSymbol || p.symbol}${p.snapshot?.quoteBasis ? " · " + p.snapshot.quoteBasis : ""}`;
      p.statusEl.className = "mc-badge good";
      p.freshness = `${provTag} LIVE`;
      p.emptyEl.style.display = "none";
      renderPanelOverlays(p);
    }
  }

  function refreshAll() {
    if (!active) return;
    panels.forEach((p) => loadPanel(p));
  }

  function redrawOverlays() {
    if (!active) return;
    panels.forEach((p) => renderPanelOverlays(p));
  }

  return {
    show,
    hide,
    isActive: () => active,
    setSyncSymbol: (v) => { syncSymbol = Boolean(v); },
    setSyncCrosshair: (v) => { syncCrosshair = Boolean(v); },
    setOverlaysVisible: (v) => { overlaysVisible = Boolean(v); redrawOverlays(); },
    setAllSymbols,
    getActiveSnapshot,
    getAllSnapshots: () => panels.map((p) => ({
      panelIndex: p.index,
      symbol: p.symbol,
      timeframe: p.timeframe,
      provider: p.provider,
      providerSymbol: p.snapshot?.providerSymbol || p.symbol,
      quoteBasis: p.snapshot?.quoteBasis || null,
      freshness: p.freshness,
      lastPrice: p.lastPrice,
      direction: p.analysis?.direction ?? "none",
      barCount: p.bars.length,
    })),
    refreshAll,
    redrawOverlays,
    applyTick,
    destroy: () => {
      destroyed = true;
      resizeObserver?.disconnect();
      panels.forEach((p) => { try { p.chart?.remove(); } catch (_) {} });
    },
  };
}
