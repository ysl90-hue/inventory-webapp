# Inventory Web App (Next.js + Supabase)

## Step 2: Run the web app

1. Copy `.env.example` to `.env.local`
2. Fill in Supabase URL / anon key
3. Install packages
4. Start dev server

```bash
cd web
npm install
npm run dev
```

## Notes

- This app uses the `apply_stock_transaction` RPC from `/supabase/schema.sql`
- The UI reads `parts` and `stock_transactions`
- Authentication UI is not added yet (policies currently require `authenticated`)

# Browser regression test

Start Next.js in `web` with `npm run dev -- --hostname 127.0.0.1 --port 3103`.
From the repository root, run `node web/tests/inventory-browser.mjs` with Node.js 22 or later and Chrome.
Set `CHROME_BIN` to the Chrome executable if it differs from the macOS default.
The test reads the Supabase URL from `web/.env.local` to name a fake auth cookie.
Chrome uses a temporary profile, and the test intercepts all application API and external requests with fixtures.
No test run needs a live database.

