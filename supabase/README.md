# Supabase Edge Functions

This directory mirrors the deployed Supabase Edge Function entrypoints for project `aouelkzcedquhbfaqpiu`.

- Keep server-side credentials in Supabase Edge Function Secrets only. Never copy secret values into this repository or browser code.
- `SUPABASE_PUBLISHABLE_KEYS` is a browser-safe publishable key bundle; it is not a service-role secret.
- `SUPABASE_SECRET_KEYS` contains privileged server-side credentials and must never be committed or sent to the browser.
- The legacy `zentrix-ai` endpoint and the `zentrix-biquote-test` diagnostic enforce the `zentrix_owner_access` allow-list in addition to JWT validation.
- The `zentrix-live-stream` endpoint validates the session and the same owner allow-list before accessing Twelve Data credentials.
- Manual trade execution only. No Edge Function in this workspace should place broker orders autonomously.

The deployed versions are tracked in the commit/PR history. Before deploying any function, compare the checked-in source with the deployed version and run static/integration tests.
