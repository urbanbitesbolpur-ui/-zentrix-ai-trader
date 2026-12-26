# ZENTRIX AI TRADER

A mobile-first market-analysis workspace backed by Supabase. ZENTRIX analyses market data and explains evidence; the user makes every execution decision manually outside the app.

## Current capabilities
- Supabase email/password authentication and owner-restricted workspace access.
- Multi-timeframe market analysis, technical indicators, market-structure evidence and chart annotations.
- OpenRouter-powered natural-language conversation and analysis explanations.
- Twelve Data price feed integration, including a live tick stream for supported symbols.
- Economic-calendar ingestion and data-quality / freshness checks.
- Manual chart drawing tools, saved conversations and an illustrative risk calculator.
- Explicit manual-execution-only positioning. No broker account is connected and ZENTRIX does not place orders.

## Live data status (checked 26 December 2026)
- Twelve Data is marked connected in Supabase; display rights and exact symbol coverage remain subject to the user's provider plan.
- The economic calendar provider is marked connected, but its terms-verification flag is still false. Calendar freshness alone must not be treated as proof of licensing or complete coverage.
- The latest inspected Supabase snapshot (26 December 2026) contains 12,777 stored candle records and 632 news-event rows. Coverage is partial; counts change as synchronization runs. Coverage is partial: BTCUSD and XAUUSD have all seven configured timeframes; most other listed symbols have only one to five timeframes. A missing or stale timeframe must be reported as unavailable and must not be filled with invented data.
- OANDA v20 and MT5 broker feeds are not configured. They are not required for the current analysis-only product scope.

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
