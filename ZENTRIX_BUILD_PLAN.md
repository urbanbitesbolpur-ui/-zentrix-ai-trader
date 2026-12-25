# ZENTRIX — Engineering Build Plan

This file is the implementation source of truth for the user-provided ZENTRIX product specification. Build in gated stages. Do not mark a feature complete because a UI control exists; it must work against validated data and pass its acceptance checks.

## Non-negotiable architecture

1. Market provider → ingestion/cache → data-quality validation → deterministic calculations → strategy modules → evidence aggregation → AI interpretation → risk validation → chart annotations → visual verification → user explanation → monitoring/alerts.
2. Code calculates prices, indicators, structure, levels, risk and reward-to-risk. The language model explains supplied evidence; it does not invent market facts or override deterministic decisions.
3. Manual execution only. Never imply an order was placed.
4. If required data is stale, delayed, conflicting, unlicensed for the intended use, or unavailable, show that state and block a trade candidate.
5. No paid provider or feature is enabled without explicit user approval.

## Baseline audit — 2026-12-25

### Present in the repository/project
- Mobile-responsive dark workspace with original ZENTRIX branding.
- Lightweight Charts candlestick chart and 1m/5m/15m/30m/1h/4h/1D selectors.
- Supabase authentication, market-data cache, realtime subscription and price-sync Edge Function.
- Deterministic multi-timeframe OHLC structure analysis and a separate AI explanation layer.
- Database tables for market data, data sources, news events, analysis runs, setup checks, trade plans, manual trades, alerts, risk state and journal entries.
- Chart overlay canvas exists; drawings are hidden by default.
- Current price provider code includes Twelve Data symbols including XAUUSD, XAGUSD, FX, crypto and ETF proxies.

### Gaps found in the baseline
- No voice-call interface or voice capture flow.
- No selectable AI model/strength or thinking-level controls.
- No automatic-vs-approval workflow for an analysis plan.
- No visible four-step progress checklist with per-step completion and current action.
- No complete drawing toolbar for line/zone/Fibonacci/wave/text/eraser and no verified drag/edit/delete workflow.
- No verified countdown timer, full-screen answer mode, or full-screen chart mode.
- No end-to-end trade lifecycle monitor for PENDING/ACTIVE/TARGET HIT/STOPPED/CANCELLED.
- No verified entry/stop/target alert delivery.
- News ingestion is not Forex Factory; current database has a ShowMyTrades calendar provider and its terms flag is not verified.
- No historical replay/backtest acceptance harness was found in the frontend audit.
- Current data provider coverage and licensing/display rights must be revalidated before broad distribution or extra symbols are enabled.

## Delivery stages and gates

### Stage 0 — Data trust and observability
- Establish explicit provider, symbol, timeframe, timestamp, delay, license/terms and candle-quality state.
- Validate OHLC invariants, duplicates, gaps, timestamp ordering, closed-candle semantics and source freshness.
- Make the analyst distinguish live, delayed, stale, partial and unavailable data.
- A stale or unapproved feed must never produce BUY/SELL trade instructions.
- Acceptance: repeatable SQL/data tests pass for XAUUSD on all seven timeframes; stale and missing-feed simulations return an explicit blocked state.

### Stage 1 — Deterministic market engine
- Implement isolated strategy modules: market structure, liquidity, FVG, order blocks, premium/discount, Fibonacci and indicators.
- Apply the requested hierarchy: 1H direction, 15M setup, 5M entry, 1M refinement; retain 4H/1D context and explicitly report conflicts.
- Confirm structure only from closed candles; mark the still-forming candle as provisional.
- Score setup quality out of 100, not win probability.
- Acceptance: each module passes historical fixtures with known expected levels; multi-timeframe conflict fixtures cannot silently become aligned.

### Stage 2 — Chart annotations and drawing tools
- Store drawing anchors as candle time + price, not screen pixels.
- Draw one labelled AI item at a time; verify each annotation against source candles and price coordinates.
- Support line, zone, Fibonacci, wave labels, text and eraser; user can move, edit and delete.
- Add SMC/ICT, support/resistance, trend/channel, volume-profile and Elliott labels only when the underlying calculation/data is available.
- Acceptance: annotations remain aligned after zoom, pan, timeframe switch and reload; no unsupported order-flow/volume-profile claims.

### Stage 3 — Trade planning and risk
- Produce a plan only after all mandatory confirmations and data checks pass.
- Calculate entry, stop, targets and reward-to-risk deterministically; enforce the user's configured minimum (default example 1:3).
- Add plan approval gate and statuses PENDING, ACTIVE, TARGET HIT, STOPPED, CANCELLED.
- No broker execution; user manually places trades.
- Acceptance: historical scenarios verify RR, invalidation, status transitions and no-trade cases.

### Stage 4 — Analyst experience
- Keep chart above chat on mobile; add full-screen chart and answer.
- Add quick actions, voice UI, model/strength and thinking-level controls only when their backend behaviour is real and transparent.
- Show four-step plan progress and the exact current action.
- Preserve chart context across follow-up questions.
- Acceptance: natural language market questions route to market analysis; follow-ups stay attached to the active symbol/chart; no generic historical market article is returned for a live-chart question.

### Stage 5 — News, monitoring and alerts
- Select a permitted calendar source; implement cached event ingestion, freshness checks and high-impact USD warnings.
- User requested Forex Factory specifically; use it only if an authorized, reliable feed/file and usage permission are available. Otherwise disclose the alternative provider and its limitations.
- Track price against approved plans and deliver entry/stop/target alerts with deduplication.
- Acceptance: stale/unavailable news is disclosed; simulated price paths trigger each alert once and status transitions correctly.

### Stage 6 — Historical validation and release
- Run deterministic historical replay across multiple market regimes and symbols.
- Report sample size, spread/slippage assumptions, fees, drawdown and out-of-sample results; never promise profit.
- Test mobile layout, authentication, provider failures, rate limits, RLS and secrets handling.
- Acceptance: no stage is called complete until its tests pass and the deployed build is verified.

## Current next priority

Stage 0 is first. The existing UI has several controls/features missing, but improving the appearance before data-quality and closed-candle tests would hide the most important risks. Do not proceed to trade automation; execution remains manual.
