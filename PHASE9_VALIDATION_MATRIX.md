# Phase 9 — Validation and Release Gate

This matrix distinguishes automated checks from work that still requires a real browser, authenticated provider feeds, or a representative historical dataset.

## Automated checks
- JavaScript syntax validation for frontend modules.
- Deterministic unit tests for data contracts, confirmed pivots, volume preservation, knowledge modules, independent LONG/SHORT scoring, adversarial decision gates, structural trade construction, chart plan drawings, setup lifecycle, chronological backtest, walk-forward segmentation, and seeded bootstrap resampling.
- Deno type-check for every Supabase Edge Function in the repository.
- CI does not deploy any function or change production data.

## Required manual matrix (not yet verified)
| Area | Matrix | Acceptance evidence |
|---|---|---|
| Chart layout | 1 / 2 / 4 panels | Screenshot at identical symbol, timeframe and candle snapshot |
| Theme | Dark / light | No clipped labels, unreadable overlays or contrast regressions |
| Presets | Scalping / intraday / swing / position | Same snapshot and strategy output compared across presets |
| Providers | Binance crypto; OANDA FX/metals; Twelve Data ETFs | Provider, symbol and quote-basis match chart and analysis |
| Streaming | WebSocket reconnect, stale feed, forming candle | No stale candle represented as live/closed |
| Analysis | Fresh, partial, stale and missing timeframes | Correct disclosure; no fabricated direction |
| Drawings | AI plan plus manual drawings | AI layer toggles independently; manual drawings persist |
| Lifecycle | TP1, TP2, TP3, SL and stale feed | Stop-first same-candle handling; no false live monitoring |
| Persistence | Refresh and account/session changes | Confirm intended persistence behavior with real backend |
| AI service | Authenticated request, timeout, partial stream, provider error | Explicit failure state; no stale response displayed as fresh |

## Evidence limitations
- CI passing is not evidence of profitable trading.
- No real broker fills, spreads, funding, borrow, market impact or latency are simulated unless explicitly supplied.
- The bootstrap module resamples supplied realized trade returns; it is not a substitute for independent out-of-sample validation.
- Walk-forward windows are chronological data partitions. Strategy fitting and parameter selection must be done independently inside each training window.
- Do not interpret uncalibrated evidence scores as probabilities.
- Do not merge or deploy until the manual matrix is completed and explicitly reviewed.
