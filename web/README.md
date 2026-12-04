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

# Isolated PostgreSQL tests

From the repository root, run `PG_BIN=/opt/homebrew/opt/postgresql@17/bin node web/tests/inventory-db.mjs`
with PostgreSQL 17 tools installed. On other systems, set `PG_BIN` to the absolute
directory containing `initdb`, `pg_ctl`, and `psql`. The runner starts and stops
its own disposable PostgreSQL cluster and verifies the data directory and Unix
socket connection before applying `supabase/schema.sql` and `supabase/auth_roles.sql`.
It does not accept a database URL, read `.env.local`, or listen on TCP.

This suite exercises repository SQL through PostgreSQL sessions. It uses minimal
Auth and Storage fixtures and explicit fixture grants to model Supabase-managed
objects. It does not verify deployed grants, token issuance or expiry, the
PostgREST gateway, or HTTP faults. The grade and duplicate tests characterize
known behavior in the checked-in SQL; a passing run does not mean those risks
are mitigated.

For an Auth/HTTP integration run, use a separate local Supabase stack with
synthetic users only. Confirm the app points to the local stack before issuing
any writes, then inject failures at the gateway before dispatch, after commit,
and between reclassification calls. Compare each response to fixture stock and
transaction rows. Never point a fault-injection run at a deployed database.

# Stock operation cutover

1. Back up the production database and verify restore in an isolated environment.
   Run `supabase/audit_stock_grades.sql` read-only. Review negative grades separately
   from legacy opening stock differences. Do not overwrite either automatically.
2. Confirm the deployed function signature and grants against `schema.sql` and
   `auth_roles.sql`. In staging, apply `supabase/stock_atomic_v2.sql` after both files.
   Run the isolated tests and verify actual Auth, PostgREST, and account policies.
3. Drain stock writes during cutover. Apply the migration first, then deploy the
   matching app and require clients to reload. The prior RPC is kept for internal
   execution but its public grants are removed. Old clients and new clients
   pointed at an unmigrated DB fail closed. Do not regrant the legacy write route.
4. Verify worker and admin writes, anonymous denial, grade shortages, replay and
   ownership, date cutoff, and a forced ledger failure in staging before opening writes.
5. On rollback, pause writes and preserve stock, ledger, and request records.
   Roll back presentation independently or deploy a compatible forward fix.
   Do not restore an old snapshot over committed post-cutover transactions.

The browser keeps known in-flight request IDs per account and origin. Old
`inventory-review:` entries remain in storage with unknown ownership. Have an
administrator reconcile these separately before allowing affected legacy work
to be repeated. A missing server result is inconclusive while a request may
still be running. A different request UUID is a different operation.

For v2.3.0, apply `supabase/stock_corrections_v3.sql` after
`supabase/stock_atomic_v2.sql`. This revokes direct ledger update/delete grants
and adds the admin-only atomic correction RPC and internal audit log.
During cutover, suspend legacy correction clients and verify that the old
direct-write path cannot be used. Do not run the two migrations in reverse.
Reclassification links in legacy entries are inferred conservatively from
grade, memo and matching record attributes. Singles that may belong to a pair
are blocked pending an explicitly designed pair-correction workflow.

Review deployed function grants read-only before and after the cutover using
`information_schema.routine_privileges` and `pg_policies`. Include
`save_stock_operation`, `correct_stock_entry`, the old stock RPC and the
ledger tables. Keep the correction audit table and stock request table in
the backup and preserve both through rollback. Verify the new app against
staging before resuming writes. A missing RPC is a stop condition.

### v2.3.1 staging and cutover

Apply `supabase/stock_recovery_v4.sql` after `stock_corrections_v3.sql`.
Verify `stock_correction_result`, the public stock RPC, and the revoked legacy
and internal RPC grants before allowing writes. Back up the pair-link, request,
correction and inventory tables together. Preserve newly committed records if
you pause or roll back the app. A missing or unauthorized result lookup does
not prove that a correction failed. Leave its request pending.

For full local integration, install and start a Docker-compatible runtime with
approval, then install the Supabase CLI (on macOS with Homebrew,
`brew install supabase/tap/supabase`). In a separate local test checkout, run
`supabase init`, `supabase start`, and `supabase status`. Use the local API URL
and local keys in a test-only Next.js environment. Before applying SQL, verify
the connection is the loopback database of that stack and is backed by its
disposable local volume. Apply `schema.sql`, `auth_roles.sql`,
`stock_atomic_v2.sql`, `stock_corrections_v3.sql`, and `stock_recovery_v4.sql`
in order. Create synthetic users through local Auth and assign the fixture
administrator role only there. Never link the CLI to the production project
or reuse its credentials or data in this run.

Before opening production writes, reconcile legacy pending work, audit grade
stocks, rehearse a restore, and run actual Auth/API/RPC tests in staging.
Use a local fault proxy for pre-dispatch and post-commit response loss. On a
test device, also exercise mobile quantity input, keyboard and rotation;
scan a fixture QR/barcode; print one fixture label; and verify modal return,
quantity and selection retention. Use Safari and Chrome where available.

