/**
 * ZENTRIX AI Trading — Coordinate-Locked Drawing & Visual Analysis Engine
 *
 * Every drawing is anchored exclusively by { time (unix sec), price }.
 * Coordinates are recalculated dynamically from Lightweight Charts scales on
 * every render so zoom, pan, resize, layout switches, and new candles never
 * drift drawings.
 */

export const AI_LAYERS = [
  { key: "structure", label: "Structure", desc: "HH/HL/LH/LL, BOS, CHoCH" },
  { key: "liquidity", label: "Liquidity", desc: "BSL, SSL, EQH, EQL, Sweeps, IDM" },
  { key: "order_block", label: "OB", desc: "Order Blocks" },
  { key: "fvg", label: "FVG", desc: "Fair Value Gaps & CE" },
  { key: "sr", label: "S/R & TL", desc: "Support/Resistance & Trendlines" },
  { key: "zones", label: "P/D", desc: "Premium/Discount & Equilibrium" },
  { key: "scenarios", label: "Scenarios", desc: "Bull/Bear Projections" },
  { key: "setup", label: "Setup", desc: "Entry / SL / TP R:R Box" },
];

export const DEFAULT_ENABLED_LAYERS = new Set([
  "structure",
  "liquidity",
  "order_block",
  "fvg",
  "sr",
  "zones",
  "scenarios",
  "setup",
]);

/**
 * Binary-search snap any unix-second timestamp to the nearest bar <= t
 * so Lightweight Charts v4 timeToCoordinate() never returns null inside history.
 */
export function snapTimestampToBar(t, barTimes) {
  const num = Number(t);
  if (!Number.isFinite(num) || !Array.isArray(barTimes) || !barTimes.length) return num;
  if (num < barTimes[0] || num > barTimes[barTimes.length - 1]) return num;
  let lo = 0;
  let hi = barTimes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (barTimes[mid] <= num) lo = mid;
    else hi = mid - 1;
  }
  return barTimes[lo];
}

/**
 * Map a unix-second timestamp to plot X coordinate, gracefully handling
 * anchors slightly before the first bar or projected into future space.
 */
export function resolveTimeX(time, timeScale, barTimes, plotWidth, stepSeconds = 60) {
  const t = Number(time);
  if (!Number.isFinite(t) || !timeScale) return null;
  const direct = timeScale.timeToCoordinate(t);
  if (direct != null && Number.isFinite(direct)) return direct;

  if (Array.isArray(barTimes) && barTimes.length) {
    const snapped = snapTimestampToBar(t, barTimes);
    const sx = timeScale.timeToCoordinate(snapped);
    if (sx != null && Number.isFinite(sx)) {
      if (t > barTimes[barTimes.length - 1]) {
        // Project future coordinate using observed bar spacing
        const barsAhead = (t - barTimes[barTimes.length - 1]) / Math.max(1, stepSeconds);
        const lastX = timeScale.timeToCoordinate(barTimes[barTimes.length - 1]);
        const prevX = barTimes.length >= 2 ? timeScale.timeToCoordinate(barTimes[barTimes.length - 2]) : null;
        const barPx = lastX != null && prevX != null && lastX > prevX ? lastX - prevX : 8;
        return (lastX ?? sx) + barsAhead * barPx;
      }
      return sx;
    }
    const vis = timeScale.getVisibleRange?.();
    if (vis) {
      if (t < Number(vis.from)) return 0;
      if (t > Number(vis.to)) return plotWidth;
    }
  }
  return null;
}

function fmtCompactPrice(price) {
  const n = Number(price);
  if (!Number.isFinite(n)) return "";
  const d = Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 50 ? 3 : 4;
  return n.toLocaleString("en-US", { maximumFractionDigits: d });
}

function fmtTimeShort(unixSec) {
  const ms = Number(unixSec) * 1000;
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

function drawTag(ctx, text, x, y, color, plotWidth, h, bg = "#070c09ee") {
  ctx.font = "600 9.5px 'DM Mono', monospace";
  const tw = ctx.measureText(text).width + 10;
  const xx = Math.max(3, Math.min(Math.max(3, plotWidth - tw - 2), x));
  const yy = Math.max(13, Math.min(h - 5, y));
  ctx.fillStyle = bg;
  ctx.strokeStyle = color + "55";
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(xx, yy - 12, tw, 15, 3);
  else ctx.rect(xx, yy - 12, tw, 15);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(text, xx + 5, yy - 1.5);
  return { x: xx, y: yy - 12, w: tw, h: 15 };
}

function drawArrowHead(ctx, x1, y1, x2, y2, size = 8) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - size * Math.cos(angle - Math.PI / 6), y2 - size * Math.sin(angle - Math.PI / 6));
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - size * Math.cos(angle + Math.PI / 6), y2 - size * Math.sin(angle + Math.PI / 6));
  ctx.stroke();
}

export function inferDrawingLayer(d) {
  if (d?.layer) return d.layer;
  const t = d?.type;
  if (t === "event" || t === "bos_line") return "structure";
  if (t === "liquidity" || t === "inducement") return "liquidity";
  if (t === "order_block") return "order_block";
  if (t === "fvg") return "fvg";
  if (t === "sr_zone" || t === "trendline") return "sr";
  if (t === "range" || t === "premium_zone" || t === "discount_zone") return "zones";
  if (t === "scenario_arrow") return "scenarios";
  if (t === "rr_box") return "setup";
  return "structure";
}

/**
 * Render AI drawings + manual user drawings + active draft onto a canvas.
 * Returns { drawn, skipped, total, hitBoxes } for stats and interactive tooltips.
 */
export function renderOverlays({
  ctx,
  width,
  height,
  dpr = 1,
  chart,
  series,
  barTimes = [],
  stepSeconds = 60,
  aiDrawings = [],
  userDrawings = [],
  extraDrawings = [],
  drawingDraft = null,
  selectedUserDrawingId = null,
  enabledLayers = DEFAULT_ENABLED_LAYERS,
  overlaysEnabled = true,
  overlayFilter = "all",
  aiOverlaySelection = [],
  revealProgress = null,
  hoveredDrawingId = null,
}) {
  if (!ctx || !chart || !series || width < 10 || height < 10) {
    return { drawn: 0, skipped: 0, total: 0, hitBoxes: [] };
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const ts = chart.timeScale();
  const pw = typeof ts.width === "function" ? ts.width() : Math.max(10, width - 65);
  const hitBoxes = [];
  const renderedIds = new Set();
  let drawn = 0;
  let skipped = 0;
  let total = 0;

  const colOf = (d) => {
    if (d.status === "invalidated") return "#6e7a72";
    if (d.type === "liquidity" && d.direction === "sell") return "#f09090";
    if (d.type === "liquidity" && d.direction === "buy") return "#7be098";
    if (d.type === "inducement") return "#e8c479";
    if (d.type === "sr_zone") return d.direction === "buy" ? "#71d496" : "#e5927c";
    if (d.direction === "buy") return "#8be39c";
    if (d.direction === "sell") return "#ef8787";
    return "#9cb0a3";
  };

  // --- 1. AI Drawings ---
  if (overlaysEnabled && Array.isArray(aiDrawings) && aiDrawings.length) {
    const seenKeys = new Set();
    for (const d of aiDrawings) {
      if (!d) continue;
      const t = d.type;
      const dir = d.direction;
      const layer = inferDrawingLayer(d);
      if (enabledLayers && !enabledLayers.has(layer)) continue;
      if (aiOverlaySelection.length && !aiOverlaySelection.includes(t) && !aiOverlaySelection.includes(layer)) continue;

      if (
        (overlayFilter === "fvg" && t !== "fvg") ||
        (overlayFilter === "order_block" && t !== "order_block") ||
        (overlayFilter === "bullish_order_block" && !(t === "order_block" && dir === "buy")) ||
        (overlayFilter === "bearish_order_block" && !(t === "order_block" && dir === "sell")) ||
        (overlayFilter === "liquidity" && t !== "liquidity") ||
        (overlayFilter === "inducement" && t !== "inducement") ||
        (overlayFilter === "premium_discount" && t !== "premium_zone" && t !== "discount_zone" && t !== "range") ||
        (overlayFilter === "events" && t !== "event" && t !== "bos_line") ||
        (overlayFilter === "sr" && t !== "sr_zone" && t !== "trendline") ||
        (overlayFilter === "not_order_block" && t === "order_block") ||
        (overlayFilter === "not_fvg" && t === "fvg") ||
        (overlayFilter === "not_liquidity" && t === "liquidity")
      ) continue;

      const prog = revealProgress ? (revealProgress.get(d) ?? 0) : 1;
      if (prog <= 0) continue;
      total++;

      const cl = colOf(d);
      const isHovered = hoveredDrawingId && d.id === hoveredDrawingId;
      ctx.save();
      ctx.lineWidth = isHovered ? 2.1 : 1.15;

      if (t === "liquidity" || t === "range" || t === "inducement") {
        const price = Number(d.price);
        const y = series.priceToCoordinate(price);
        if (y === null || !Number.isFinite(price)) { skipped++; ctx.restore(); continue; }
        const dedupKey = `${t}:${price.toFixed(5)}`;
        if (seenKeys.has(dedupKey)) { drawn++; ctx.restore(); continue; }
        seenKeys.add(dedupKey);
        const x1 = resolveTimeX(d.startTime, ts, barTimes, pw, stepSeconds) ?? 0;
        const xs = Math.max(0, Math.min(pw - 12, x1));
        ctx.strokeStyle = cl;
        ctx.globalAlpha = d.status === "swept" ? 0.45 : t === "range" ? 0.62 : 0.88;
        ctx.setLineDash(t === "inducement" ? [2, 4] : t === "liquidity" ? [4, 3] : [7, 4]);
        ctx.beginPath();
        ctx.moveTo(xs, y);
        ctx.lineTo(xs + (pw - xs) * prog, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        if (prog >= 0.55) {
          const text = `${d.label || t} · ${fmtCompactPrice(price)}${d.status === "swept" ? " ✓" : ""}`;
          const box = drawTag(ctx, text, Math.max(4, xs + 4), y - 2, cl, pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "bos_line") {
        const price = Number(d.price);
        const y = series.priceToCoordinate(price);
        const x1 = resolveTimeX(d.startTime, ts, barTimes, pw, stepSeconds);
        const x2 = resolveTimeX(d.endTime ?? d.time, ts, barTimes, pw, stepSeconds);
        if (y === null || x1 === null || x2 === null) { skipped++; ctx.restore(); continue; }
        const sx = Math.max(0, x1);
        const ex = Math.min(pw, x2);
        ctx.strokeStyle = cl;
        ctx.lineWidth = isHovered ? 2.2 : 1.4;
        ctx.setLineDash(d.event === "CHoCH" ? [] : [5, 3]);
        ctx.beginPath();
        ctx.moveTo(sx, y);
        ctx.lineTo(sx + (ex - sx) * prog, y);
        ctx.stroke();
        ctx.setLineDash([]);
        if (prog >= 0.6) {
          const midX = (sx + ex) / 2 - 22;
          const box = drawTag(ctx, d.label || d.event, midX, dir === "buy" ? y - 4 : y + 16, cl, pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "fvg" || t === "order_block" || t === "premium_zone" || t === "discount_zone" || t === "sr_zone") {
        const x1 = resolveTimeX(d.startTime, ts, barTimes, pw, stepSeconds);
        const x2 = resolveTimeX(d.endTime, ts, barTimes, pw, stepSeconds);
        const y1 = series.priceToCoordinate(Number(d.priceHigh));
        const y2 = series.priceToCoordinate(Number(d.priceLow));
        if (y1 === null || y2 === null || x1 === null) { skipped++; ctx.restore(); continue; }
        const left = Math.max(0, x1);
        const right = x2 === null ? pw : Math.min(pw, Math.max(left + 18, x2));
        const top = Math.min(y1, y2);
        const hh = Math.max(3, Math.abs(y2 - y1));
        const ww = Math.max(4, (right - left) * prog);
        const isZone = t === "premium_zone" || t === "discount_zone";
        const alphaHex = isZone ? "0d" : d.status === "mitigated" ? "10" : isHovered ? "2e" : "1c";
        ctx.fillStyle = (dir === "buy" ? "#7be098" : "#ef8787") + alphaHex;
        ctx.fillRect(left, top, ww, hh);
        ctx.strokeStyle = cl;
        ctx.globalAlpha = isZone ? 0.32 : d.status === "mitigated" ? 0.55 : 0.85;
        ctx.setLineDash(t === "fvg" ? [4, 3] : t === "sr_zone" ? [2, 3] : []);
        ctx.strokeRect(left, top, ww, hh);
        ctx.setLineDash([]);
        // Draw CE 50% line for FVGs
        if (t === "fvg" && Number.isFinite(Number(d.ce))) {
          const ceY = series.priceToCoordinate(Number(d.ce));
          if (ceY !== null) {
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(left, ceY);
            ctx.lineTo(left + ww, ceY);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }
        ctx.globalAlpha = 1;
        if (prog >= 0.5 && !isZone) {
          const txt = `${d.label || t}${d.status === "partially_mitigated" ? " · ½" : d.status === "mitigated" ? " · mit" : ""}`;
          const box = drawTag(ctx, txt, left + 4, top + 13, cl, pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "trendline" && Array.isArray(d.points) && d.points.length >= 2) {
        const [p1, p2] = d.points;
        const x1 = resolveTimeX(p1.time, ts, barTimes, pw, stepSeconds);
        const y1 = series.priceToCoordinate(Number(p1.price));
        const x2 = resolveTimeX(p2.time, ts, barTimes, pw, stepSeconds);
        const y2 = series.priceToCoordinate(Number(p2.price));
        if ([x1, y1, x2, y2].some((v) => v == null)) { skipped++; ctx.restore(); continue; }
        // Extend modestly forward into right margin
        const ex = x1 + (x2 - x1) * prog;
        const ey = y1 + (y2 - y1) * prog;
        ctx.strokeStyle = cl;
        ctx.lineWidth = isHovered ? 2.2 : 1.35;
        ctx.setLineDash([6, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = cl;
        ctx.beginPath(); ctx.arc(x1, y1, 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(ex, ey, 2.5, 0, Math.PI * 2); ctx.fill();
        if (prog >= 0.8) {
          const box = drawTag(ctx, d.label || "TL", (x1 + ex) / 2, (y1 + ey) / 2 - 4, cl, pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "scenario_arrow" && Array.isArray(d.points) && d.points.length >= 2) {
        const [p1, p2] = d.points;
        const x1 = resolveTimeX(p1.time, ts, barTimes, pw, stepSeconds);
        const y1 = series.priceToCoordinate(Number(p1.price));
        const x2 = resolveTimeX(p2.time, ts, barTimes, pw, stepSeconds);
        const y2 = series.priceToCoordinate(Number(p2.price));
        if ([x1, y1, x2, y2].some((v) => v == null)) { skipped++; ctx.restore(); continue; }
        const clampX2 = Math.min(pw - 8, x2);
        const ex = x1 + (clampX2 - x1) * prog;
        const ey = y1 + (y2 - y1) * prog;
        ctx.strokeStyle = cl;
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.setLineDash([]);
        if (prog >= 0.9) drawArrowHead(ctx, x1, y1, ex, ey, 8);
        if (prog >= 0.85) {
          const box = drawTag(ctx, `${d.label} → ${fmtCompactPrice(p2.price)}`, ex - 24, dir === "buy" ? ey - 6 : ey + 17, cl, pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "rr_box") {
        const entry = Number(d.entry);
        const sl = Number(d.stopLoss);
        const tp = Number(d.takeProfit);
        if (![entry, sl, tp].every(Number.isFinite) || entry <= 0 || sl <= 0 || tp <= 0) { skipped++; ctx.restore(); continue; }
        const isLong = dir === "buy";
        if (isLong ? !(entry > sl && tp > entry) : !(sl > entry && tp < entry)) { skipped++; ctx.restore(); continue; }
        const rawX1 = resolveTimeX(d.startTime, ts, barTimes, pw, stepSeconds);
        const rawX2 = resolveTimeX(d.endTime, ts, barTimes, pw, stepSeconds);
        const yEntry = series.priceToCoordinate(entry);
        const ySL = series.priceToCoordinate(sl);
        const yTP = series.priceToCoordinate(tp);
        if (yEntry == null || ySL == null || yTP == null) { skipped++; ctx.restore(); continue; }
        const left = Math.max(0, Math.min(pw - 56, rawX1 ?? Math.max(8, pw - 160)));
        const right = Math.min(pw - 4, rawX2 != null ? Math.max(left + 64, rawX2) : Math.min(pw - 4, left + 130));
        const ww = Math.max(24, (right - left) * prog);
        const rrLabel = Number.isFinite(Number(d.rr)) ? Number(d.rr) : (Math.abs(tp - entry) / Math.max(1e-9, Math.abs(entry - sl))).toFixed(2);
        // Reward zone (luxury green)
        ctx.fillStyle = "#5ee08a24";
        ctx.fillRect(left, Math.min(yEntry, yTP), ww, Math.max(2, Math.abs(yTP - yEntry)));
        ctx.strokeStyle = "#6ee89a";
        ctx.lineWidth = isHovered ? 2.0 : 1.15;
        ctx.strokeRect(left, Math.min(yEntry, yTP), ww, Math.max(2, Math.abs(yTP - yEntry)));
        // Risk zone (muted crimson)
        ctx.fillStyle = "#ef777724";
        ctx.fillRect(left, Math.min(yEntry, ySL), ww, Math.max(2, Math.abs(ySL - yEntry)));
        ctx.strokeStyle = "#ef7777";
        ctx.strokeRect(left, Math.min(yEntry, ySL), ww, Math.max(2, Math.abs(ySL - yEntry)));
        // Distinct Entry / SL / TP lines extending cleanly across box
        ctx.strokeStyle = "#effbf2";
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(left, yEntry); ctx.lineTo(left + ww, yEntry); ctx.stroke();
        ctx.strokeStyle = "#7be098";
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(left, yTP); ctx.lineTo(left + ww, yTP); ctx.stroke();
        ctx.strokeStyle = "#ef8787";
        ctx.beginPath(); ctx.moveTo(left, ySL); ctx.lineTo(left + ww, ySL); ctx.stroke();
        if (prog >= 0.7) {
          const box = drawTag(ctx, `${isLong ? "LONG" : "SHORT"} 1:${rrLabel} · E ${fmtCompactPrice(entry)}`, left + 4, yEntry - 3, "#e8f9ec", pw, height);
          drawTag(ctx, `TP ${fmtCompactPrice(tp)}`, left + 4, yTP + (isLong ? 14 : -3), "#7be098", pw, height);
          drawTag(ctx, `SL ${fmtCompactPrice(sl)}`, left + 4, ySL + (isLong ? -3 : 14), "#ef8787", pw, height);
          hitBoxes.push({ id: d.id, drawing: d, ...box });
        }
        if (d.id) renderedIds.add(d.id);
        drawn++;
      } else if (t === "event") {
        const x = resolveTimeX(d.time, ts, barTimes, pw, stepSeconds);
        const y = series.priceToCoordinate(Number(d.price));
        if (x === null || y === null) { skipped++; ctx.restore(); continue; }
        ctx.fillStyle = cl;
        ctx.beginPath();
        ctx.arc(x, y, isHovered ? 4.2 : 2.8, 0, Math.PI * 2);
        ctx.fill();
        const isHigh = dir === "sell";
        const box = drawTag(ctx, d.label || d.event || "EVENT", x - 10, isHigh ? y - 6 : y + 18, cl, pw, height);
        hitBoxes.push({ id: d.id, drawing: d, ...box });
        if (d.id) renderedIds.add(d.id);
        drawn++;
      }

      ctx.restore();
    }
  }

  // --- 2. Manual User Drawings & Extra Structure / Draft ---
  const manualList = [...extraDrawings, ...userDrawings];
  if (drawingDraft) {
    manualList.push({
      id: "draft",
      type: drawingDraft.type,
      points: [...drawingDraft.points, ...(drawingDraft.preview ? [drawingDraft.preview] : [])],
      text: drawingDraft.text,
      color: "#f1d18c",
    });
  }

  for (const d of manualList) {
    const p1 = d.points?.[0];
    const p2 = d.points?.[1];
    if (!p1) continue;
    const pr = revealProgress && String(d.id || "").startsWith("ai-structure-")
      ? (revealProgress.get(d) ?? 0)
      : 1;
    if (pr <= 0) continue;
    const x1 = resolveTimeX(p1.time, ts, barTimes, pw, stepSeconds);
    const y1 = series.priceToCoordinate(Number(p1.price));
    if (x1 == null || y1 == null) continue;
    const x2 = p2 ? resolveTimeX(p2.time, ts, barTimes, pw, stepSeconds) : null;
    const y2 = p2 ? series.priceToCoordinate(Number(p2.price)) : null;
    const col = d.color || "#b8f58a";
    ctx.save();
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = d.id === selectedUserDrawingId ? 2.2 : 1.5;

    if (d.type === "horizontal") {
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y1);
      ctx.lineTo(pw, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      drawTag(ctx, `${d.label || "H-LINE"} · ${fmtCompactPrice(p1.price)}`, Math.max(4, x1), y1 - 3, col, pw, height);
    } else if (d.type === "trendline" && x2 != null && y2 != null) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 + (x2 - x1) * pr, y1 + (y2 - y1) * pr);
      ctx.stroke();
      ctx.fillRect(x1 - 3, y1 - 3, 6, 6);
      if (pr >= 1) ctx.fillRect(x2 - 3, y2 - 3, 6, 6);
    } else if (d.type === "arrow" && x2 != null && y2 != null) {
      const ex = x1 + (x2 - x1) * pr;
      const ey = y1 + (y2 - y1) * pr;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      if (pr >= 1) drawArrowHead(ctx, x1, y1, ex, ey, 9);
    } else if (d.type === "vertical") {
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, 0);
      ctx.lineTo(x1, height);
      ctx.stroke();
      ctx.setLineDash([]);
      drawTag(ctx, `V-LINE · ${fmtTimeShort(p1.time)}`, x1 + 4, 20, col, pw, height);
    } else if (d.type === "measure" && x2 != null && y2 != null) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 + (x2 - x1) * pr, y1 + (y2 - y1) * pr);
      ctx.stroke();
      const delta = Number(p2.price) - Number(p1.price);
      const pct = Number(p1.price) ? (delta / Number(p1.price)) * 100 : 0;
      const mins = Math.round(Math.abs(Number(p2.time) - Number(p1.time)) / 60);
      if (pr >= 1) {
        drawTag(ctx, `${delta >= 0 ? "+" : ""}${fmtCompactPrice(delta)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · ${mins}m`, Math.min(x1, x2) + 5, Math.min(y1, y2) - 7, col, pw, height);
      }
    } else if (d.type === "zone" && x2 != null && y2 != null) {
      const l = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const ww = Math.max(2, Math.abs(x2 - x1));
      const hh = Math.max(2, Math.abs(y2 - y1));
      ctx.globalAlpha = 0.14;
      ctx.fillRect(l, top, ww, hh);
      ctx.globalAlpha = 1;
      ctx.strokeRect(l, top, ww, hh);
      ctx.fillRect(x1 - 3, y1 - 3, 6, 6);
      ctx.fillRect(x2 - 3, y2 - 3, 6, 6);
    } else if (d.type === "fib" && x2 != null && y2 != null) {
      const lo = Math.min(p1.price, p2.price);
      const hi = Math.max(p1.price, p2.price);
      for (const lv of [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
        const price = lo + (hi - lo) * lv;
        const y = series.priceToCoordinate(price);
        if (y == null) continue;
        ctx.strokeStyle = lv === 0.618 || lv === 0.786 ? "#b8f58a" : col;
        ctx.beginPath();
        ctx.moveTo(Math.max(0, Math.min(x1, x2)), y);
        ctx.lineTo(pw, y);
        ctx.stroke();
        drawTag(ctx, `${(lv * 100).toFixed(1)}% · ${fmtCompactPrice(price)}`, Math.max(4, Math.min(x1, x2)), y - 2, lv === 0.618 || lv === 0.786 ? "#d8ffbd" : col, pw, height);
      }
    } else if (d.type === "rr_long" || d.type === "rr_short") {
      if (x2 != null && y2 != null) {
        const isLong = d.type === "rr_long";
        const ratio = Number.isFinite(Number(d.ratio)) && Number(d.ratio) > 0 ? Number(d.ratio) : 3;
        const entry = Number(p1.price);
        const stop = Number(p2.price);
        const risk = isLong ? entry - stop : stop - entry;
        const target = isLong ? entry + risk * ratio : entry - risk * ratio;
        const yTP = risk > 0 ? series.priceToCoordinate(target) : null;
        const left = Math.min(x1, x2);
        const ww = Math.max(48, Math.abs(x2 - x1));
        if (yTP != null && risk > 0 && target > 0) {
          ctx.fillStyle = "#5ee08a24";
          ctx.fillRect(left, Math.min(y1, yTP), ww, Math.max(2, Math.abs(yTP - y1)));
          ctx.strokeStyle = "#6ee89a";
          ctx.strokeRect(left, Math.min(y1, yTP), ww, Math.max(2, Math.abs(yTP - y1)));
          ctx.fillStyle = "#ef777724";
          ctx.fillRect(left, Math.min(y1, y2), ww, Math.max(2, Math.abs(y2 - y1)));
          ctx.strokeStyle = "#ef7777";
          ctx.strokeRect(left, Math.min(y1, y2), ww, Math.max(2, Math.abs(y2 - y1)));
          ctx.strokeStyle = "#effbf2";
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(left, y1); ctx.lineTo(left + ww, y1); ctx.stroke();
          drawTag(ctx, `${isLong ? "LONG" : "SHORT"} 1:${ratio} · E ${fmtCompactPrice(entry)}`, left + 4, y1 - 3, "#e8f9ec", pw, height);
          drawTag(ctx, `TP ${fmtCompactPrice(target)}`, left + 4, yTP + (isLong ? 14 : -3), "#7be098", pw, height);
          drawTag(ctx, `SL ${fmtCompactPrice(stop)}`, left + 4, y2 + (isLong ? -3 : 14), "#ef8787", pw, height);
        } else {
          drawTag(ctx, isLong ? "SL must be below Entry" : "SL must be above Entry", left + 4, y1 - 3, "#ef8787", pw, height);
        }
      }
    } else if (d.type === "text") {
      drawTag(ctx, d.text || d.label || "NOTE", x1 + 5, y1 - 4, col, pw, height);
    }

    if (d.id) renderedIds.add(d.id);
    if (d.id === selectedUserDrawingId) {
      ctx.beginPath();
      ctx.arc(x1, y1, 5, 0, Math.PI * 2);
      ctx.stroke();
      if (x2 != null && y2 != null) {
        ctx.beginPath();
        ctx.arc(x2, y2, 5, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  return { drawn, skipped, total, hitBoxes, renderedIds };
}


/**
 * Convert a validated structural plan into independent chart RR boxes.
 * One box per target keeps TP1/TP2/TP3 visible without hiding the shared stop.
 */
export function buildTradePlanDrawings(plan, { startTime, endTime, idPrefix = "zentrix-plan" } = {}) {
  if (!plan?.valid || !["long", "short"].includes(plan.direction) || !Number.isFinite(Number(plan.entry)) || !Number.isFinite(Number(plan.stopLoss))) return [];
  if (!Number.isFinite(Number(startTime)) || !Number.isFinite(Number(endTime)) || Number(endTime) <= Number(startTime)) return [];
  return (Array.isArray(plan.targets) ? plan.targets : []).filter(t => Number.isFinite(Number(t.price))).map((target, index) => ({
    id: `${idPrefix}-${index + 1}`, type: "rr_box", layer: "setup",
    direction: plan.direction === "long" ? "buy" : "sell",
    entry: Number(plan.entry), stopLoss: Number(plan.stopLoss), takeProfit: Number(target.price),
    rr: Number.isFinite(Number(target.grossRR)) ? Number(target.grossRR) : null,
    startTime: Number(startTime), endTime: Number(endTime),
    label: target.takeProfit || `TP${index + 1}`,
    source: "structural_trade_plan", provider: plan.provider || null,
  }));
}
