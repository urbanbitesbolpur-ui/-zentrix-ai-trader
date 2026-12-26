/**
 * ZENTRIX AI Trading — Signal & Setup Lifecycle Tracker
 *
 * Tracks analysis setups strictly with real candle/price updates.
 * Never claims active monitoring when feed is stale or unavailable.
 * No automatic order execution or broker connection.
 */

export const SETUP_STATUSES = [
  "potential",
  "awaiting_confirmation",
  "confirmed",
  "active",
  "invalidated",
  "target_reached",
  "target_1_reached",
  "target_2_reached",
  "target_3_reached",
  "stop_loss_reached",
  "expired",
  "completed",
];

export const SETUP_STATUS_META = {
  potential: { label: "Potential", tone: "muted" },
  awaiting_confirmation: { label: "Awaiting Confirmation", tone: "warn" },
  confirmed: { label: "Confirmed", tone: "good" },
  active: { label: "Active", tone: "good" },
  invalidated: { label: "Invalidated", tone: "bad" },
  target_reached: { label: "Target Reached", tone: "good" },
  target_1_reached: { label: "TP1 Reached", tone: "good" },
  target_2_reached: { label: "TP2 Reached", tone: "good" },
  target_3_reached: { label: "TP3 Reached", tone: "good" },
  stop_loss_reached: { label: "Stop Reached", tone: "bad" },
  expired: { label: "Expired", tone: "muted" },
  completed: { label: "Completed", tone: "muted" },
};

const TERMINAL_STATUSES = new Set([
  "invalidated",
  "target_reached",
  "target_3_reached",
  "stop_loss_reached",
  "expired",
  "completed",
]);

const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000;

export function buildSetupDedupeKey({ symbol, timeframe, direction, entry, stopLoss }) {
  const round = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(3) : "na");
  return `${String(symbol || "").toUpperCase()}|${String(timeframe || "")}|${String(direction || "")}|${round(entry)}|${round(stopLoss)}`;
}

/**
 * Create a new normalized setup record from an analysis result or setup candidate.
 */
export function createSetupRecord({
  symbol,
  timeframe,
  direction,
  entryZone,
  stopLoss,
  targets = [],
  riskReward = null,
  status = "potential",
  confirmationConditions = [],
  invalidationConditions = [],
  summary = "",
  grade = null,
  score = null,
  dataQuality = null,
  snapshot = null,
  provider = null,
  providerSymbol = null,
  quoteBasis = null,
  strategy = null,
  regime = null,
  costs = null,
  opportunityScores = null,
  nowIso = new Date().toISOString(),
  expiryMs = DEFAULT_EXPIRY_MS,
}) {
  const dir = String(direction || "long").toLowerCase().includes("short") || String(direction).toLowerCase() === "sell"
    ? "short"
    : "long";
  const entryLow = Number(entryZone?.low ?? entryZone?.mid ?? entryZone);
  const entryHigh = Number(entryZone?.high ?? entryZone?.mid ?? entryZone);
  const entryMid = Number.isFinite(Number(entryZone?.mid))
    ? Number(entryZone.mid)
    : Number.isFinite(entryLow) && Number.isFinite(entryHigh)
      ? (entryLow + entryHigh) / 2
      : null;

  const validStatus = SETUP_STATUSES.includes(status) ? status : "potential";
  const createdMs = Date.parse(nowIso);
  const expiresAt = Number.isFinite(createdMs)
    ? new Date(createdMs + expiryMs).toISOString()
    : null;

  return {
    id: (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : `setup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    dedupe_key: buildSetupDedupeKey({
      symbol,
      timeframe,
      direction: dir,
      entry: entryMid,
      stopLoss,
    }),
    symbol: String(symbol || "").toUpperCase(),
    timeframe: String(timeframe || "15m"),
    direction: dir,
    entry_low: Number.isFinite(entryLow) ? entryLow : null,
    entry_high: Number.isFinite(entryHigh) ? entryHigh : null,
    entry_mid: entryMid,
    stop_loss: Number.isFinite(Number(stopLoss)) ? Number(stopLoss) : null,
    targets: Array.isArray(targets) ? targets.filter((t) => Number.isFinite(Number(t?.price))).map((t, i) => ({
      label: t.label || `TP${i + 1}`,
      price: Number(t.price),
      rr: Number.isFinite(Number(t.rr)) ? Number(t.rr) : null,
      reason: String(t.reason || ""),
    })) : [],
    risk_reward: Number.isFinite(Number(riskReward)) ? Number(riskReward) : null,
    confirmation_conditions: Array.isArray(confirmationConditions) ? confirmationConditions : [],
    invalidation_conditions: Array.isArray(invalidationConditions) ? invalidationConditions : [],
    status: validStatus,
    status_history: [{ status: validStatus, at: nowIso, reason: "Setup saved from analysis." }],
    monitoring_state: "manual_review",
    created_at: nowIso,
    updated_at: nowIso,
    expires_at: expiresAt,
    grade,
    score,
    data_quality: dataQuality,
    summary: String(summary || "").slice(0, 800),
    analysis_snapshot: snapshot || null,
    provider: provider || snapshot?.provider || null,
    provider_symbol: providerSymbol || snapshot?.providerSymbol || null,
    quote_basis: quoteBasis || snapshot?.quoteBasis || null,
    snapshot_id: snapshot?.snapshotId || null,
    strategy: strategy || null,
    regime: regime || null,
    costs: costs || null,
    opportunity_scores: opportunityScores || null,
    reached_targets: [],
    realized_r: null,
  };
}

/**
 * Evaluate a single setup against a REAL market candle { time, open, high, low, close }.
 * Prevents false transitions when data is missing/stale or already terminal.
 */
export function evaluateSetupAgainstCandle(setup, candle, options = {}) {
  if (!setup || TERMINAL_STATUSES.has(setup.status)) return { setup, changed: false };
  const feedLive = options.feedFresh === true;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Check expiry first
  if (setup.expires_at && nowMs > Date.parse(setup.expires_at) && !["active", "target_reached", "target_1_reached", "target_2_reached"].includes(setup.status)) {
    return {
      changed: true,
      setup: transitionSetup(setup, "expired", "Setup expired before trigger was confirmed.", nowIso, "paused_stale_feed"),
    };
  }

  if (!candle || !feedLive) {
    if (setup.monitoring_state !== "paused_stale_feed") {
      return {
        changed: true,
        setup: { ...setup, monitoring_state: "paused_stale_feed" },
      };
    }
    return { setup, changed: false };
  }

  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (![high, low, close].every(Number.isFinite)) return { setup, changed: false };

  const createdMs = Date.parse(setup.created_at || "");
  const candleMs = Number(candle.time) > 1e12 ? Number(candle.time) : Number(candle.time) * 1000;
  // Never trigger on candles strictly older than setup creation
  if (Number.isFinite(createdMs) && Number.isFinite(candleMs) && candleMs < createdMs - 60_000) {
    return {
      changed: setup.monitoring_state !== "live_monitored",
      setup: { ...setup, monitoring_state: "live_monitored" },
    };
  }

  const isLong = setup.direction === "long";
  const sl = setup.stop_loss;
  const tp1 = setup.targets?.[0]?.price ?? null;
  const eLow = setup.entry_low ?? setup.entry_mid;
  const eHigh = setup.entry_high ?? setup.entry_mid;

  // 1. Active setup: check Stop Loss / Target hits strictly (SL checked conservatively first if both touched in same bar)
  if (["active", "target_1_reached", "target_2_reached"].includes(setup.status)) {
    // Stop wins when a candle touches both the stop and the next target.
    if (Number.isFinite(sl) && (isLong ? low <= sl : high >= sl)) {
      return { changed: true, setup: transitionSetup(setup, "stop_loss_reached", `Market candle breached stop loss (${sl}).`, nowIso, "live_monitored") };
    }
    const reached = Array.isArray(setup.reached_targets) ? setup.reached_targets : [];
    const nextIndex = reached.length;
    const nextTarget = setup.targets?.[nextIndex];
    if (nextTarget && Number.isFinite(Number(nextTarget.price)) && (isLong ? high >= Number(nextTarget.price) : low <= Number(nextTarget.price))) {
      const nextStatus = setup.targets.length === 1 ? "target_reached" : nextIndex >= 2 ? "target_3_reached" : nextIndex === 1 ? "target_2_reached" : "target_1_reached";
      const updated = transitionSetup({ ...setup, reached_targets: [...reached, nextTarget.label || `TP${nextIndex + 1}`] }, nextStatus,
        `Market candle reached ${nextTarget.label || `TP${nextIndex + 1}`} (${nextTarget.price}).`, nowIso, "live_monitored");
      return { changed: true, setup: nextIndex >= setup.targets.length - 1 && setup.targets.length > 1 ? transitionSetup(updated, "completed", "All configured targets reached.", nowIso, "live_monitored") : updated };
    }
    return { changed: setup.monitoring_state !== "live_monitored", setup: { ...setup, monitoring_state: "live_monitored" } };
  }

  // 2. Pending setups (potential / awaiting_confirmation / confirmed)
  if (Number.isFinite(sl) && (isLong ? close < sl : close > sl)) {
    return {
      changed: true,
      setup: transitionSetup(setup, "invalidated", `Candle closed beyond invalidation/SL (${sl}) prior to entry.`, nowIso, "live_monitored"),
    };
  }

  if (setup.status === "confirmed" && Number.isFinite(eLow) && Number.isFinite(eHigh)) {
    const touchedEntry = high >= eLow && low <= eHigh;
    if (touchedEntry) {
      return {
        changed: true,
        setup: transitionSetup(setup, "active", `Price entered entry zone (${eLow}–${eHigh}).`, nowIso, "live_monitored"),
      };
    }
  }

  return {
    changed: setup.monitoring_state !== "live_monitored",
    setup: { ...setup, monitoring_state: "live_monitored" },
  };
}

export function transitionSetup(setup, nextStatus, reason = "", atIso = new Date().toISOString(), monitoringState = setup.monitoring_state) {
  if (!SETUP_STATUSES.includes(nextStatus)) return setup;
  if (setup.status === nextStatus) return { ...setup, monitoring_state: monitoringState };
  return {
    ...setup,
    status: nextStatus,
    monitoring_state: monitoringState,
    updated_at: atIso,
    status_history: [
      ...(Array.isArray(setup.status_history) ? setup.status_history : []),
      { status: nextStatus, at: atIso, reason },
    ].slice(-20),
  };
}

export function addSetupDeduplicated(list, record) {
  const existing = Array.isArray(list) ? list : [];
  if (!record?.dedupe_key) return { list: [record, ...existing], duplicate: false };
  const match = existing.find((item) => item.dedupe_key === record.dedupe_key && !TERMINAL_STATUSES.has(item.status));
  if (match) return { list: existing, duplicate: true, existing: match };
  return { list: [record, ...existing].slice(0, 120), duplicate: false };
}

export function setupToChartDrawing(setup) {
  if (!setup || !Number.isFinite(setup.entry_mid) || !Number.isFinite(setup.stop_loss) || !setup.targets?.length) return null;
  const createdSec = Math.floor((Date.parse(setup.created_at || "") || Date.now()) / 1000);
  const stepMap = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 };
  const step = stepMap[setup.timeframe] ?? 900;
  return {
    id: `setup-plot-${setup.id}`,
    layer: "setup",
    type: "rr_box",
    timeframe: setup.timeframe,
    direction: setup.direction === "long" ? "buy" : "sell",
    startTime: createdSec,
    endTime: createdSec + step * 18,
    entry: setup.entry_mid,
    entryLow: setup.entry_low ?? setup.entry_mid,
    entryHigh: setup.entry_high ?? setup.entry_mid,
    stopLoss: setup.stop_loss,
    takeProfit: setup.targets[0].price,
    tp2: setup.targets[1]?.price ?? null,
    rr: setup.risk_reward,
    label: `${setup.direction.toUpperCase()} 1:${setup.risk_reward ?? "?"}`,
    status: setup.status,
    evidence: `${setup.symbol} ${setup.timeframe} ${setup.status.replace(/_/g, " ")}: ${setup.summary || ""}`,
  };
}


export function summarizeClosedSetupPerformance(setups = []) {
  const closed = setups.filter(s => ["completed", "stop_loss_reached", "target_reached", "target_3_reached"].includes(s.status) && Number.isFinite(Number(s.realized_r)));
  if (!closed.length) return { sampleSize: 0, winRate: null, expectancyR: null, outcomes: "no_closed_outcomes" };
  const values = closed.map(s => Number(s.realized_r));
  return { sampleSize: values.length, winRate: values.filter(v => v > 0).length / values.length, expectancyR: values.reduce((a,b)=>a+b,0) / values.length, outcomes: "closed_outcomes_only", limitation: "Descriptive sample statistics only; no significance or future-performance claim." };
}
