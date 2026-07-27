# CommissionOS — live demo

Data-center commissioning prototype: point-schedule import, live BACnet points (simulated),
AI mapping suggestions, field verification, issues, and a hash-chained audit ledger.

## Run it

```bash
npm install
npm start          # http://localhost:3000  (or PORT=4173 npm start)
```

The SQLite database (`commissionos.db`) is created and seeded automatically on first run.
To wipe and reseed the demo data at any time:

```bash
npm run seed
```

## What's inside

| File | Purpose |
|---|---|
| `server.js` | Express API + WebSocket live feed + static frontend |
| `db.js` | SQLite schema (better-sqlite3) |
| `seed.js` | Deterministic demo dataset (Ashburn DC-4 · Data Hall 2) |
| `simulator.js` | In-process gateway simulator — random-walk drift on live points |
| `ledger.js` | Append-only hash-chained ledger + verification |
| `public/` | Frontend (vanilla JS, no build step) |
| `commissionos_mock.html` | Original static design mock (reference only) |
| `CommissionOS_Product_Specification*.md` | Product specs |

## Demo tips

- **Web · Cx Manager** — dashboard, mapping workbench (keys: `A` approve, `R` reject, `J`/`K` navigate), issues, ledger.
- **Field App · Technician** — open a work package, tap a point, watch the live value stream, then Verify or Fail (Fail opens an issue routed to the integrator).
- "Simulate dead zone" queues verifications offline with idempotency keys; restoring signal syncs them.
- Records & Ledger → "Re-verify" re-walks the whole hash chain.

Requires Node 18+ and an internet connection for Google Fonts (falls back to system fonts offline).
