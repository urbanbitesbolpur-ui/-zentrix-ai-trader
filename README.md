# ZENTRIX AI TRADER

A mobile-first market-intelligence dashboard backed by the existing Supabase project.

## Current capabilities
- Supabase email/password authentication.
- Backend health/status via the authenticated `zentrix-status` Edge Function.
- Account-scoped counts for stored market data, analysis runs, trade plans and unread alerts.
- Provider configuration and terms-verification status.
- Latest stored market records with timestamps and data-quality labels.
- Explicit risk protocol and manual-execution-only positioning.

## Important limitations
This frontend does not create a live market feed. The current Supabase provider records are not configured and the market-data table is empty. The dashboard must show that state rather than invent prices. Broker specifications and licensed market/news data integrations are still required.

No service-role key or secret key belongs in this repository. `config.js` contains only the Supabase publishable key, which is intended for public clients; Row Level Security and authenticated Edge Functions remain essential.

## Deploy
A GitHub Actions workflow in `.github/workflows/deploy-pages.yml` deploys the root directory to GitHub Pages on pushes to `main`. In the repository's Settings → Pages, select **GitHub Actions** as the build and deployment source if GitHub has not enabled it automatically.

## Local preview
Serve this folder over HTTP (not by opening `index.html` as a file) so ES modules can load.
