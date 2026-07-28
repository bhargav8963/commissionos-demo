# CommissionOS — live demo

Data-center commissioning prototype: point-schedule import, live BACnet points (simulated),
AI mapping suggestions, field verification, issues, and a hash-chained audit ledger.

## Run it

```bash
# 1. Start Postgres 15 (Docker), dev DB on port 5433
docker run -d --name commissionos-pg \
  -e POSTGRES_USER=commissionos -e POSTGRES_PASSWORD=commissionos \
  -e POSTGRES_DB=commissionos -p 127.0.0.1:5433:5432 postgres:15

# 2. Install, migrate, seed
npm install
npm run migrate     # schema → commissionos (dev). Test DB: npm run migrate:test
npm run seed        # deterministic demo dataset (dev/staging only)

npm start           # http://localhost:4173  (or PORT=xxxx npm start)

npm test            # migrate:test + node --test (needs the test DB to exist:
                    #   psql ... -c 'CREATE DATABASE commissionos_test')
npm run lint        # parse-check every tracked JS file
npm run audit       # production dependency audit
npm run bench       # engine benchmark ratchet (offline, no DB)
```

To wipe and reseed the demo data at any time: `npm run seed`.

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgres://commissionos:commissionos@localhost:5433/commissionos` | Primary connection. **Required** when `NODE_ENV=production` — the app refuses to boot without it rather than silently using localhost. |
| `TEST_DATABASE_URL` | `…/commissionos_test` | Used by `npm test`. |
| `PORT` | `4173` | HTTP port. |
| `TRUST_PROXY` | `0` | Number of proxy hops to trust. Set this behind a load balancer, or `req.ip` is the balancer and every user shares one rate-limit bucket. |
| `COOKIE_INSECURE` | `true` outside production | Set `false` to force the `Secure` flag on session cookies. Secure is the default everywhere except local plain-HTTP dev. |
| `ALLOWED_ORIGINS` | — | Comma-separated extra origins accepted by the same-origin check on state-changing requests. |
| `PGPOOL_MAX`, `PGPOOL_CONNECT_MS`, `PGSTATEMENT_TIMEOUT_MS` | `10`, `5000`, `30000` | Connection pool sizing and timeouts. |
| `PGSSLMODE=disable`, `PGSSL_NO_VERIFY=true` | — | TLS escape hatches; TLS is on by default for non-localhost hosts. |
| `RATE_LIMIT_DISABLED` | `false` | Test-only switch; the limiter is covered directly in `test/regressions.test.js`. |

Schedule import accepts **`.csv` and `.xlsx`**. Legacy binary `.xls` is rejected
at upload with a message to re-save as `.xlsx` (the parser cannot read BIFF, so
accepting it only produced uploads that always failed).

## Sign in

The app is session-authenticated (httpOnly `cos_session` cookie). Seeded demo
accounts — password `demo1234` for all:

| Email | Role | Can do |
|---|---|---|
| `priya@vectorcx.example` | Cx Manager | imports, engine re-runs, approve/reject/assign mappings, issue transitions + close, verify |
| `marcus@vectorcx.example` | Field Technician | work packages, live values, verify/fail |
| `dana@integritycontrols.example` | Controls Integrator | issue acknowledge / ready-for-retest |
| `sam@meridian.example` | Owner · view only | dashboards, exports, ledger |

API: `/api/v1` — auth (`/auth/login`, `/auth/logout`, `/me`) plus everything
project-scoped under `/api/v1/projects/:projectId/…` (dashboard, equipment,
design-points, gateways, live-points, mappings (+`/suggest`), work-packages
(+`/items`, `/events`, `/events:batch`), issues, ledger, imports, revisions).
Errors are RFC 7807 problem+json.

## What's inside

| File | Purpose |
|---|---|
| `server.js` | Express API + WebSocket live feed + static frontend |
| `db/index.js` | Postgres pool + transaction helper (node-pg, parameterized SQL) |
| `migrations/` | node-pg-migrate schema migrations (0001 = target schema, 0004 = integrity constraints + indexes) |
| `auth/` | Sessions, scrypt passwords, RBAC + tenancy middleware |
| `engine/` | Matching engine (pure scoring) + `bench/` ratchet |
| `routes/` | `project.js` (dashboards, mappings, events, issues, ledger), `imports.js` (Workstream A) |
| `lib/` | Column detection, validation rules, rate limiting, Idempotency-Key, logging |
| `seed.js` | Deterministic demo dataset (Ashburn DC-4 · Data Hall 2) — refuses to run in production |
| `simulator.js` | In-process gateway simulator — dev/staging only, refuses to run in production |
| `ledger.js` | Append-only hash-chained ledger + verification |
| `public/` | Frontend (vanilla JS, no build step) |
| `commissionos_mock.html` | Original static design mock (reference only) |
| `CommissionOS_Product_Specification*.md` | Product specs; `CommissionOS_Production_Spec_v3.md` is the build plan |

### Not built yet

These are later milestones in `CommissionOS_Production_Spec_v3.md`, not defects.
The UI shows them as placeholders that say so: the edge gateway agent (M3 — the
simulator stands in), the installable offline PWA with photo capture (M4), and
the PDF commissioning record, template library and gateway claim/discovery flows
(M5). OIDC/SSO and MFA are also outstanding against spec C1.

## Demo tips

- Sign in as **Priya** (Cx Manager) for the full desktop: dashboard, mapping workbench (keys: `A` approve, `R` reject, `J`/`K` navigate, **Re-run engine** button), schedule import wizard (upload → map columns → validate → commit as the next revision, with dispositions for changed verified points), issues, ledger.
- Sign in as **Marcus** (Technician) and switch to **Field App · Technician** — open a work package, tap a point, watch the live value stream, then Verify or Fail (Fail opens an issue routed to the integrator).
- "Simulate dead zone" queues verifications offline with idempotency keys; restoring signal syncs them (`events:batch` when more than one is queued).
- Sign in as **Dana** to move issues open → acknowledged → ready-for-retest; only Priya can close them.
- Records & Ledger → "Re-verify" re-walks the whole hash chain.

Requires Node 18+ and an internet connection for Google Fonts (falls back to system fonts offline).
