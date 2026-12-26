/**
 * ZENTRIX AI Trading — Intent Router & Chart Action Execution Engine
 *
 * Separates user intent cleanly so chart-action requests ("draw a 1:3 long setup",
 * "draw horizontal line at 2650", "switch to 15m", "remove drawings", "read last 5 candles")
 * EXECUTE directly against the real chart engine and return a verified receipt —
 * instead of dumping an unstructured technical-indicator report.
 */

import { TIMEFRAME_SECONDS, formatPrice } from "./analysis-engine.js";
import { resolveSymbolToken, resolveTimeframeToken } from "./market-data-contract.js";

/**
 * Compute & strictly validate exact Risk:Reward trade-setup levels.
 *
 * Long:
 *   Risk   = Entry - Stop Loss
 *   Reward = Risk * ratio
 *   Target = Entry + Reward
 *
 * Short:
 *   Risk   = Stop Loss - Entry
 *   Reward = Risk * ratio
 *   Target = Entry - Reward
 */
export function calculateRRSetupLevels({
  direction,
  entry,
  stopLoss,
  ratio = 3,
}) {
  const dir = String(direction || "").toLowerCase().includes("short") || String(direction).toLowerCase() === "sell"
    ? "short"
    : "long";
  const e = Number(entry);
  const sl = Number(stopLoss);
  const r = Number(ratio);

  if (!Number.isFinite(e) || e <= 0) return { ok: false, error: "Entry price must be a positive finite number." };
  if (!Number.isFinite(sl) || sl <= 0) return { ok: false, error: "Stop Loss price must be a positive finite number." };
  if (!Number.isFinite(r) || r <= 0 || r > 20) return { ok: false, error: "Risk:Reward ratio must be between 0 and 20." };

  const risk = dir === "long" ? e - sl : sl - e;
  if (risk <= 0) {
    return {
      ok: false,
      error: dir === "long"
        ? `Invalid LONG geometry: Entry (${formatPrice(e)}) must be strictly above Stop Loss (${formatPrice(sl)}).`
        : `Invalid SHORT geometry: Stop Loss (${formatPrice(sl)}) must be strictly above Entry (${formatPrice(e)}).`,
    };
  }

  const riskPct = (risk / e) * 100;
  if (riskPct < 0.001) {
    return { ok: false, error: `Stop distance (${formatPrice(risk)}) is unrealistically small (<0.001% of price).` };
  }

  const reward = risk * r;
  const target = dir === "long" ? e + reward : e - reward;
  if (!Number.isFinite(target) || target <= 0) {
    return { ok: false, error: `Calculated Take Profit (${target}) is invalid.` };
  }

  const round = (v) => Math.round(v * 1e6) / 1e6;
  return {
    ok: true,
    direction: dir,
    ratio: round(r),
    entry: round(e),
    stopLoss: round(sl),
    takeProfit: round(target),
    risk: round(risk),
    reward: round(reward),
    riskPct: Math.round(riskPct * 1000) / 1000,
    actualRR: round(reward / risk),
  };
}

/**
 * Derive a realistic structural setup anchor from the REAL active chart snapshot
 * when the user requests e.g. "draw a 1:3 long setup" without typing exact numbers.
 */
export function deriveSetupLevelsFromChart({ direction, ratio = 3, snapshot, activeAnalysis, pinnedCursor }) {
  if (!snapshot || !snapshot.closedCandles?.length) {
    return { ok: false, error: "Cannot draw setup: no valid market candles are loaded on the chart." };
  }
  const dir = String(direction || "").toLowerCase() === "short" ? "short" : "long";
  const lastPrice = snapshot.latestPrice ?? snapshot.lastClosedCandle?.close;
  const entry = pinnedCursor?.price && Number.isFinite(pinnedCursor.price) ? pinnedCursor.price : lastPrice;
  if (!Number.isFinite(entry) || entry <= 0) {
    return { ok: false, error: "Cannot determine a valid entry price from current chart data." };
  }

  const tfFrame = activeAnalysis?.timeframes?.[snapshot.timeframe];
  const atr = Number.isFinite(tfFrame?.indicators?.volatility?.atr14)
    ? tfFrame.indicators.volatility.atr14
    : Math.max(entry * 0.002, (snapshot.closedCandles.slice(-20).reduce((s, b) => s + (b.high - b.low), 0) / Math.min(20, snapshot.closedCandles.length)));

  const recentBars = snapshot.closedCandles.slice(-15);
  let stopLoss;
  let basis;
  if (dir === "long") {
    const swingLow = Math.min(...recentBars.map((b) => b.low));
    const obLow = tfFrame?.orderBlocks?.find((z) => z.direction === "buy" && z.low < entry)?.low;
    const rawSl = Number.isFinite(obLow) ? Math.min(obLow, entry - atr * 0.5) : Math.min(swingLow, entry - atr * 0.8);
    stopLoss = rawSl - atr * 0.15;
    basis = Number.isFinite(obLow) ? "bullish OB low − 0.15×ATR buffer" : "recent 15-bar swing low − 0.15×ATR buffer";
    if (stopLoss >= entry || stopLoss <= 0) stopLoss = entry - Math.max(atr * 1.2, entry * 0.002);
  } else {
    const swingHigh = Math.max(...recentBars.map((b) => b.high));
    const obHigh = tfFrame?.orderBlocks?.find((z) => z.direction === "sell" && z.high > entry)?.high;
    const rawSl = Number.isFinite(obHigh) ? Math.max(obHigh, entry + atr * 0.5) : Math.max(swingHigh, entry + atr * 0.8);
    stopLoss = rawSl + atr * 0.15;
    basis = Number.isFinite(obHigh) ? "bearish OB high + 0.15×ATR buffer" : "recent 15-bar swing high + 0.15×ATR buffer";
    if (stopLoss <= entry) stopLoss = entry + Math.max(atr * 1.2, entry * 0.002);
  }

  const calc = calculateRRSetupLevels({ direction: dir, entry, stopLoss, ratio });
  if (!calc.ok) return calc;
  return {
    ...calc,
    derived: true,
    basis,
    entrySource: pinnedCursor ? "pinned_cursor" : snapshot.latestPriceKind,
  };
}

function parseNumber(s) {
  if (!s) return NaN;
  return Number(String(s).replace(/,/g, ""));
}

/**
 * Deterministic intent & parameter parser.
 * Classifies prompt into one exact action type with extracted parameters.
 */
export function classifyUserIntent(rawPrompt, context = {}) {
  const prompt = String(rawPrompt || "").trim();
  const p = prompt.toLowerCase();

  if (!prompt) return { intent: "conversation", params: {} };

  // 1. Remove / clear drawing actions
  if (/\b(remove|delete|clear|hide|erase)\b/.test(p) && /\b(drawing|drawings|setup|setups|annotation|annotations|overlay|overlays|all lines|ai marks|lines|zones?)\b/.test(p)) {
    const target = /\bmanual|user\b/.test(p) ? "manual"
      : /\bsetup|rr|trade\b/.test(p) ? "setups"
      : /\ball\b/.test(p) && !/\bai\b/.test(p) ? "all_ai"
      : "ai";
    return { intent: "remove_drawing", params: { target } };
  }

  // 2. Switch symbol action (explicit control commands only, not analytical questions)
  const symMatch = prompt.match(/^(?:switch|change|open|go|load)\s+(?:the\s+)?(?:(?:chart|symbol|market)\s+)?(?:to\s+)?([A-Za-z0-9/&-]{3,14})(?:\s+chart)?[.!?]?$/i);
  if (symMatch) {
    const sym = resolveSymbolToken(symMatch[1]);
    if (sym) return { intent: "switch_symbol", params: { symbol: sym } };
  }

  // 3. Change timeframe action
  const tfMatch = prompt.match(/^(?:switch|change|set|show|open|go to)\s+(?:the\s+)?(?:chart\s+)?(?:timeframe\s+(?:to\s+)?)?(?:to\s+)?(1\s?m(?:in(?:ute)?)?|5\s?m(?:in(?:ute)?)?|15\s?m(?:in(?:ute)?)?|30\s?m(?:in(?:ute)?)?|1\s?h(?:r|our)?|4\s?h(?:r|our)?|1\s?d(?:ay)?|daily|m1|m5|m15|m30|h1|h4|d1)(?:\s+chart|\s+timeframe)?[.!?]?$/i);
  if (tfMatch) {
    const tf = resolveTimeframeToken(tfMatch[1]);
    if (tf) return { intent: "change_timeframe", params: { timeframe: tf } };
  }

  // 4. Draw trade setup action (HIGHEST PRIORITY over generic marketMode!)
  const hasDrawVerb = /\b(draw|plot|mark|sketch|show|put|add|place)\b/.test(p);
  const hasSetupWords = /\b(1\s*:\s*\d+(?:\.\d+)?|rr|r\/r|risk[\s:-]*reward|long\s+setup|short\s+setup|buy\s+setup|sell\s+setup|trade\s+setup|position\s+box|long\s+position|short\s+position|entry.*(?:sl|stop)|sl.*(?:entry|tp))\b/.test(p);
  if (hasDrawVerb && hasSetupWords && !/\b(do a full|full market analysis|why|explain)\b/.test(p)) {
    const ratioMatch = p.match(/1\s*:\s*(\d+(?:\.\d+)?)/);
    const ratio = ratioMatch ? Number(ratioMatch[1]) : 3;

    const explicitlyShort = /\b(short|sell|bearish)\b/.test(p);
    const explicitlyLong = /\b(long|buy|bullish)\b/.test(p);
    const direction = explicitlyShort && !explicitlyLong ? "short"
      : explicitlyLong && !explicitlyShort ? "long"
      : context.bias === "sell" ? "short"
      : "long";

    const entryMatch = p.match(/\bentry\s*(?:at|@|=|:)?\s*([\d,]+(?:\.\d+)?)/i);
    const slMatch = p.match(/\b(?:sl|stop\s*loss|stop)\s*(?:at|@|=|:)?\s*([\d,]+(?:\.\d+)?)/i);
    const tpMatch = p.match(/\b(?:tp|take\s*profit|target)\s*(?:at|@|=|:)?\s*([\d,]+(?:\.\d+)?)/i);

    return {
      intent: "draw_trade_setup",
      params: {
        direction,
        ratio: Number.isFinite(ratio) && ratio > 0 ? ratio : 3,
        entry: entryMatch ? parseNumber(entryMatch[1]) : null,
        stopLoss: slMatch ? parseNumber(slMatch[1]) : null,
        takeProfit: tpMatch ? parseNumber(tpMatch[1]) : null,
      },
    };
  }

  // 5. Add chart annotation (horizontal line, S/R zone, text note)
  if (hasDrawVerb && !/\b(all|important|structure|structures|fvg|ob|order block|liquidity|bos|choch|mss|swing)\b/.test(p)) {
    const zoneMatch = p.match(/\b(support|resistance|s\/r|zone|box|supply|demand)\b.*?(?:at|from|between)?\s*([\d,]+(?:\.\d+)?)\s*(?:-|to|and|–)\s*([\d,]+(?:\.\d+)?)/i);
    if (zoneMatch) {
      const a = parseNumber(zoneMatch[2]);
      const b = parseNumber(zoneMatch[3]);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const isRes = /resistance|supply/i.test(zoneMatch[1]);
        return {
          intent: "add_annotation",
          params: {
            kind: "zone",
            low: Math.min(a, b),
            high: Math.max(a, b),
            direction: isRes ? "sell" : "buy",
            label: isRes ? "Resistance Zone" : "Support Zone",
          },
        };
      }
    }

    const hLineMatch = p.match(/\b(horizontal(?:\s+line)?|h-?line|line|level|support|resistance|entry\s+line|stop\s+loss\s+line|tp\s+line|take\s+profit\s+line)\b.*?(?:at|@|=|:)?\s*([\d,]+(?:\.\d+)?)/i);
    if (hLineMatch) {
      const price = parseNumber(hLineMatch[2]);
      if (Number.isFinite(price) && price > 0) {
        const k = hLineMatch[1].toLowerCase();
        const label = k.includes("entry") ? "Entry"
          : k.includes("stop") ? "Stop Loss"
          : k.includes("tp") || k.includes("profit") ? "Take Profit"
          : k.includes("support") ? "Support"
          : k.includes("resistance") ? "Resistance"
          : "Level";
        const direction = label === "Stop Loss" || label === "Resistance" ? "sell"
          : label === "Take Profit" || label === "Support" ? "buy" : "neutral";
        return {
          intent: "add_annotation",
          params: { kind: "horizontal", price, label, direction },
        };
      }
    }

    const noteMatch = prompt.match(/\b(?:note|label|text|annotate)\s+["']?([^"']+?)["']?\s+(?:at|@)\s*([\d,]+(?:\.\d+)?)/i);
    if (noteMatch) {
      const price = parseNumber(noteMatch[2]);
      if (Number.isFinite(price) && price > 0) {
        return {
          intent: "add_annotation",
          params: { kind: "text", text: noteMatch[1].trim().slice(0, 60), price },
        };
      }
    }
  }

  // 6. Read / audit candle & current price data directly from the active chart snapshot
  if (/\b(read|show|list|give|audit|report|what(?:'s| is| are))\b/.test(p) && /\b(last\s+\d+\s+(?:closed\s+)?candles?|latest\s+(?:closed\s+)?candle|current\s+(?:forming\s+)?candle|forming\s+candle|current\s+price|ohlc|candle\s+data|displayed\s+price|chart\s+price)\b/.test(p) && !/\banaly[sz]e|setup|trade\b/.test(p)) {
    const countMatch = p.match(/last\s+(\d+)\s+(?:closed\s+)?candles?/);
    return { intent: "read_candle_data", params: { count: countMatch ? Math.min(20, Math.max(1, Number(countMatch[1]))) : 5 } };
  }

  // 7. Explain cursor
  if (/\b(cursor|pinned\s+(?:price|level)|under\s+(?:my|the)\s+cursor|this\s+pinned)\b/.test(p)) {
    return { intent: "explain_cursor", params: {} };
  }

  // 8. Build trade plan (text plan request)
  if (/\b(build|create|give)\b.{0,20}\btrade\s+plan\b/.test(p)) {
    return { intent: "build_trade_plan", params: {} };
  }

  // 9. Market analysis vs generic conversation
  if (/\b(?:analy[sz]e|analysis|scan|read (?:the )?(?:chart|market)|market structure|current structure|current market|market update|market outlook|should i (?:buy|sell|long|short|enter)|buy signal|sell signal|where.*enter|draw.*structure|mark.*structure)\b/.test(p)) {
    return { intent: "analyze_chart", params: {} };
  }

  return { intent: "conversation", params: {} };
}

/**
 * Execute a classified chart action against the real chart runtime and return
 * a strict verification receipt. NEVER fakes success.
 */
export function executeChartAction(classified, deps) {
  const { intent, params = {} } = classified || {};
  const snapshot = deps.getSnapshot?.();
  const activeAnalysis = deps.getActiveAnalysis?.();
  const pinnedCursor = deps.getPinnedCursor?.();

  if (intent === "change_timeframe") {
    const tf = params.timeframe;
    const ok = Boolean(deps.changeTimeframe?.(tf));
    return {
      ok,
      intent,
      status: ok ? "executed" : "failed",
      title: ok ? `ACTION EXECUTED · TIMEFRAME ${tf.toUpperCase()}` : "ACTION FAILED",
      message: ok
        ? `Switched active chart timeframe to ${tf.toUpperCase()}.`
        : `Could not switch timeframe to ${String(tf || "").toUpperCase()}.`,
    };
  }

  if (intent === "switch_symbol") {
    const sym = params.symbol;
    const ok = Boolean(deps.switchSymbol?.(sym));
    return {
      ok,
      intent,
      status: ok ? "executed" : "failed",
      title: ok ? `ACTION EXECUTED · SYMBOL ${sym}` : "ACTION FAILED",
      message: ok
        ? `Switched active chart to ${sym} and triggered data load.`
        : `Symbol ${sym} is not supported in this workspace.`,
    };
  }

  if (intent === "remove_drawing") {
    const result = deps.clearDrawings?.(params.target || "ai") || { removed: 0, preservedManual: true };
    return {
      ok: true,
      intent,
      status: "executed",
      title: "ACTION EXECUTED · DRAWINGS UPDATED",
      message: `Removed ${result.removed} ${params.target || "ai"} drawing(s).${result.preservedManual ? " Manual user drawings were preserved." : ""}`,
      receipt: result,
    };
  }

  if (intent === "read_candle_data") {
    if (!snapshot || !snapshot.barCount) {
      return {
        ok: false,
        intent,
        status: "rejected",
        title: "NO CHART DATA",
        message: "No valid candles are loaded on the active chart. Refresh market data first.",
      };
    }
    const count = Math.min(20, Math.max(1, params.count || 5));
    const slice = snapshot.closedCandles.slice(-count);
    const lastClosed = snapshot.lastClosedCandle;
    const fmtTs = (t) => new Date(t * 1000).toISOString().replace(".000Z", "Z");
    const lines = [
      `Symbol: ${snapshot.symbol}`,
      `Provider: ${snapshot.provider}`,
      `Exchange Symbol: ${snapshot.providerSymbol || snapshot.symbol}${snapshot.quoteBasis ? ` (${snapshot.quoteBasis})` : ""}`,
      `Timeframe: ${snapshot.timeframe.toUpperCase()}`,
      `Status: ${snapshot.sourceStatus.toUpperCase()}`,
      `Latest displayed price: ${formatPrice(snapshot.latestPrice)} (${snapshot.latestPriceKind.replace(/_/g, " ")})`,
      lastClosed
        ? `Latest closed candle: ${fmtTs(lastClosed.time)} · O ${formatPrice(lastClosed.open)} · H ${formatPrice(lastClosed.high)} · L ${formatPrice(lastClosed.low)} · C ${formatPrice(lastClosed.close)}`
        : "Latest closed candle: unavailable",
      snapshot.formingCandle
        ? `Forming candle status: PRESENT (unclosed) · ${fmtTs(snapshot.formingCandle.time)} · O ${formatPrice(snapshot.formingCandle.open)} · H ${formatPrice(snapshot.formingCandle.high)} · L ${formatPrice(snapshot.formingCandle.low)} · C ${formatPrice(snapshot.formingCandle.close)}`
        : "Forming candle status: NONE / unavailable",
      `Closed candles loaded: ${snapshot.barCount}`,
      "",
      `LAST ${slice.length} CLOSED CANDLE(S)`,
      ...slice.map((b) => `- ${fmtTs(b.time)} · O ${formatPrice(b.open)} · H ${formatPrice(b.high)} · L ${formatPrice(b.low)} · C ${formatPrice(b.close)}`),
    ];
    return {
      ok: true,
      intent,
      status: "executed",
      title: "VERIFIED CHART SNAPSHOT AUDIT",
      message: lines.join("\n"),
    };
  }

  if (intent === "draw_trade_setup") {
    if (!snapshot || !snapshot.barCount) {
      return {
        ok: false,
        intent,
        status: "rejected",
        title: "DRAWING REJECTED · NO CANDLES",
        message: "Cannot draw trade setup: no validated candles are loaded on the active chart.",
      };
    }

    const levels = Number.isFinite(params.entry) && Number.isFinite(params.stopLoss)
      ? calculateRRSetupLevels({ direction: params.direction, entry: params.entry, stopLoss: params.stopLoss, ratio: params.ratio || 3 })
      : deriveSetupLevelsFromChart({ direction: params.direction, ratio: params.ratio || 3, snapshot, activeAnalysis, pinnedCursor });

    if (!levels.ok) {
      return {
        ok: false,
        intent,
        status: "rejected",
        title: "DRAWING REJECTED · INVALID LEVELS",
        message: levels.error,
      };
    }

    const step = TIMEFRAME_SECONDS[snapshot.timeframe] ?? 60;
    const anchorTime = snapshot.lastClosedCandle.time;
    const quoteTag = snapshot.providerSymbol && snapshot.providerSymbol !== snapshot.symbol
      ? ` via ${snapshot.providerSymbol}${snapshot.quoteBasis ? ` (${snapshot.quoteBasis})` : ""}`
      : "";
    const drawing = {
      id: `ai-setup-${Date.now()}`,
      source: "ai_action",
      layer: "setup",
      type: "rr_box",
      symbol: snapshot.symbol,
      provider: snapshot.provider,
      providerSymbol: snapshot.providerSymbol || snapshot.symbol,
      quoteBasis: snapshot.quoteBasis || null,
      snapshotId: snapshot.snapshotId,
      timeframe: snapshot.timeframe,
      direction: levels.direction === "long" ? "buy" : "sell",
      startTime: anchorTime,
      endTime: anchorTime + step * 18,
      entry: levels.entry,
      stopLoss: levels.stopLoss,
      takeProfit: levels.takeProfit,
      risk: levels.risk,
      reward: levels.reward,
      rr: levels.actualRR,
      label: `${levels.direction.toUpperCase()} 1:${levels.actualRR}`,
      status: "ai_drawn",
      evidence: `${levels.direction.toUpperCase()} 1:${levels.actualRR} setup · Entry ${formatPrice(levels.entry)}, SL ${formatPrice(levels.stopLoss)}, TP ${formatPrice(levels.takeProfit)}${levels.derived ? ` (derived: ${levels.basis})` : " (user-specified levels)"} · Source: ${snapshot.provider}${quoteTag}.`,
    };

    const receipt = deps.addAIDrawing?.(drawing);
    if (!receipt?.verifiedInState) {
      return {
        ok: false,
        intent,
        status: "failed",
        title: "DRAWING NOT CONFIRMED",
        message: "The chart engine did not confirm the drawing exists in chart state. Nothing was claimed as drawn.",
      };
    }

    const warnings = [];
    if (snapshot.isStale) warnings.push(`Chart data is STALE (${snapshot.candleAgeSeconds}s old) — verify live price before any manual decision.`);
    if (!receipt.renderedOnCanvas) warnings.push("Drawing is stored in state and anchored to real timestamps, but currently sits outside the visible viewport — scroll/reset chart zoom to view it.");

    const lines = [
      `Drawing ID: ${drawing.id}`,
      `Confirmed on chart: ${snapshot.symbol}${quoteTag} · ${snapshot.timeframe.toUpperCase()} (${snapshot.provider}, ${snapshot.sourceStatus.toUpperCase()})`,
      `Direction: ${levels.direction.toUpperCase()} · Ratio: 1:${levels.actualRR}`,
      `Entry: ${formatPrice(levels.entry)}${levels.derived ? ` (${levels.entrySource.replace(/_/g, " ")})` : ""}`,
      `Stop Loss: ${formatPrice(levels.stopLoss)} (Risk: ${formatPrice(levels.risk)} / ${levels.riskPct}%)`,
      `Take Profit: ${formatPrice(levels.takeProfit)} (Reward: ${formatPrice(levels.reward)})`,
      ...(levels.derived ? [`SL Basis: ${levels.basis}`] : []),
      `Verification: state=CONFIRMED · canvas_render=${receipt.renderedOnCanvas ? "VISIBLE" : "OFF_VIEW"}`,
      ...warnings.map((w) => `Warning: ${w}`),
      "Manual visualization only — no broker order was placed.",
    ];

    return {
      ok: true,
      intent,
      status: "executed",
      title: `VERIFIED DRAWING · ${levels.direction.toUpperCase()} 1:${levels.actualRR} SETUP`,
      message: lines.join("\n"),
      drawing,
      receipt,
    };
  }

  if (intent === "add_annotation") {
    if (!snapshot || !snapshot.barCount) {
      return {
        ok: false,
        intent,
        status: "rejected",
        title: "ANNOTATION REJECTED",
        message: "Load validated chart candles before adding price-anchored annotations.",
      };
    }
    const step = TIMEFRAME_SECONDS[snapshot.timeframe] ?? 60;
    const anchorTime = snapshot.lastClosedCandle.time;
    const id = `ai-note-${Date.now()}`;
    let drawing;

    if (params.kind === "zone") {
      drawing = {
        id,
        source: "ai_action",
        layer: "sr",
        type: "sr_zone",
        symbol: snapshot.symbol,
        timeframe: snapshot.timeframe,
        direction: params.direction || "buy",
        priceLow: params.low,
        priceHigh: params.high,
        price: (params.low + params.high) / 2,
        startTime: snapshot.closedCandles[Math.max(0, snapshot.closedCandles.length - 30)].time,
        endTime: anchorTime + step * 14,
        label: params.label || "Zone",
        status: "active",
        evidence: `User-requested ${params.label} at ${formatPrice(params.low)}–${formatPrice(params.high)}.`,
      };
    } else if (params.kind === "text") {
      drawing = {
        id,
        source: "ai_action",
        layer: "structure",
        type: "event",
        symbol: snapshot.symbol,
        timeframe: snapshot.timeframe,
        direction: "neutral",
        time: anchorTime,
        price: params.price,
        label: params.text,
        status: "confirmed",
        evidence: `Chart annotation placed at ${formatPrice(params.price)}.`,
      };
    } else {
      drawing = {
        id,
        source: "ai_action",
        layer: "sr",
        type: "liquidity",
        symbol: snapshot.symbol,
        timeframe: snapshot.timeframe,
        direction: params.direction || "neutral",
        price: params.price,
        startTime: snapshot.closedCandles[Math.max(0, snapshot.closedCandles.length - 40)].time,
        endTime: anchorTime + step * 14,
        label: params.label || "Level",
        status: "active",
        evidence: `User-requested ${params.label} line at ${formatPrice(params.price)}.`,
      };
    }

    const receipt = deps.addAIDrawing?.(drawing);
    if (!receipt?.verifiedInState) {
      return { ok: false, intent, status: "failed", title: "ANNOTATION FAILED", message: "Chart engine did not confirm the annotation was saved." };
    }
    return {
      ok: true,
      intent,
      status: "executed",
      title: `VERIFIED DRAWING · ${drawing.label.toUpperCase()}`,
      message: `Drawing ID: ${id}\nPlaced on ${snapshot.symbol} ${snapshot.timeframe.toUpperCase()} (${receipt.renderedOnCanvas ? "visible on canvas" : "anchored off-view — reset zoom to view"}).\n${drawing.evidence}`,
      drawing,
      receipt,
    };
  }

  return null;
}
