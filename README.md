# ZENTRIX AI TRADER

A mobile-first market-analysis workspace backed by Supabase. ZENTRIX analyses market data and explains evidence; the user makes every execution decision manually outside the app.

## Current capabilities
- Supabase email/password authentication and owner-restricted workspace access.
- Multi-timeframe market analysis, technical indicators, market-structure evidence and chart annotations.
- OpenRouter-powered natural-language conversation and analysis explanations.
- fastFOREX price feed integration, including a live tick stream for supported symbols.
- Economic-calendar ingestion and data-quality / freshness checks.
- Manual chart drawing tools, saved conversations and an illustrative risk calculator.
- Explicit manual-execution-only positioning. No broker account is connected and ZENTRIX does not place orders.

## Live data status (checked 26 December 2026)
- FastForex is deployed as the active FX/spot-metals provider. Its database source remains `not_configured` until the first authenticated candle sync succeeds; the API key and trial-plan entitlement still require a live smoke test.
- The economic calendar provider is marked connected, but its terms-verification flag is still false. Calendar freshness alone must not be treated as proof of licensing or complete coverage.
- The latest inspected Supabase snapshot (26 December 2026) contains 12,777 stored candle records and 632 news-event rows. Coverage is partial; counts change as synchronization runs. Coverage is partial: BTCUSD and XAUUSD have all seven configured timeframes; most other listed symbols have only one to five timeframes. A missing or stale timeframe must be reported as unavailable and must not be filled with invented data.
- Twelve Data has been retired from the active price-feed path. Legacy database helper RPCs are retained but unused pending a separate dependency-cleanup review. No broker execution feed is connected.

## Important limitations
- The selected data provider is not a broker execution feed. Quotes may differ from a future execution venue.
- The lot-size calculator is illustrative only because no verified broker contract specifications are connected. Do not use its output as a live order size.
- The current OHLC feed does not provide trusted exchange volume / order-flow fields. VWAP, OBV, volume profile, footprint, CVD and institutional order flow are therefore not calculated.
- Elliott Wave, harmonic patterns and Wyckoff are qualitative-only until deterministic validation modules and historical tests exist.
- Candle countdowns are based on the latest feed candle timestamps. If the timestamp is stale or no valid next candle can be inferred, the clock should show unavailable rather than invent a countdown.

No service-role key or secret key belongs in this repository. `config.js` contains only the Supabase publishable key, which is intended for public clients; Row Level Security and authenticated Edge Functions remain essential.

## Deploy
A GitHub Actions workflow in `.github/workflows/deploy-pages.yml` deploys the root directory to GitHub Pages on pushes to `main`. In the repository's Settings → Pages, select **GitHub Actions** as the build and deployment source if GitHub has not enabled it automatically.

## Local preview
Serve this folder over HTTP (not by opening `index.html` as a file) so ES modules can load.

## Modular architecture (v2)
- `analysis-engine.js` — Deterministic OHLC analysis engine: swing pivots (`HH`/`HL`/`LH`/`LL`/`EQH`/`EQL`), confirmed candle-close BOS/CHoCH vs wick sweeps, liquidity pools, displacement, FVGs (with CE 50% and mitigation/invalidation), Order Blocks, dealing range/OTE, inducement heuristics, candlestick patterns, S/R clusters, auto trendlines, hierarchical multi-timeframe reasoning (`1d` → `4h` → `1h` → `30m` → `15m` → `5m` → `1m`), scenarios, and R:R calculations.
- `drawing-engine.js` — Coordinate-locked (`time` + `price`) canvas overlay renderer with layer toggles (`structure`, `liquidity`, `order_block`, `fvg`, `sr`, `zones`, `scenarios`, `setup`), scenario arrows, Entry/SL/TP R:R boxes, manual `rr_long`/`rr_short` tools, and interactive hover tooltips explaining the evidence behind each AI drawing.
- `multi-chart.js` — Four-chart multi-timeframe layout manager with independent symbol/timeframe selectors per panel, optional symbol & crosshair synchronization, active-panel selection binding to AI context, live tick routing, and independent overlay canvases.
- `setup-tracker.js` — Setup lifecycle tracker (`potential` → `awaiting_confirmation` → `confirmed` → `active` → `target_reached` / `stop_loss_reached` / `invalidated` / `expired` / `completed`) with deduplication, conservative SL-first candle checks, and strict stale-feed guarding (never claims active monitoring when data is stale/idle).
- `tests/analysis-engine.test.mjs` — Deterministic Node.js unit test suite covering normalization, pivots, BOS vs wick sweeps, EQH/EQL, FVGs, candlestick patterns, MTF conflicts/missing timeframes, R:R math, setup lifecycle transitions, and drawing coordinate helpers.

## Verification
```bash
for file in app.js analysis-engine.js drawing-engine.js setup-tracker.js multi-chart.js; do
  node --input-type=module --check < "$file"
done
node --test tests/*.test.mjs
```
Note: All `supabase/functions/*/index.ts` Edge Functions are additionally type-checked by Deno in `.github/workflows/validate.yml`.

## Recovery & setup notes
- No database migrations or new secrets are required for the v2 frontend modules; existing Supabase auth, RLS policies, and `OPENROUTER_API_KEY` / fastFOREX / OANDA secrets remain unchanged.
- Redeploy `supabase/functions/zentrix-analyze` from this branch to apply the updated cursor-aware conversation prompts and OANDA connection readiness check on the server side.
- Authenticated live-workspace interaction against real Supabase market data should be verified after signing in with the owner account.

