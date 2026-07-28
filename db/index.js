'use strict';
/**
 * CommissionOS data-access module (Postgres).
 * Thin wrapper over node-pg: plain parameterized SQL, no ORM.
 *
 *   const { query, withTransaction } = require('./db');
 *   const { rows } = await query('SELECT * FROM project WHERE project_id = $1', [id]);
 *   await withTransaction(async (client) => {
 *     await client.query('UPDATE ...', [...]);
 *     await appendLedger(client, ...);   // ledger appends share the mutation's tx
 *   });
 */
const { Pool } = require('pg');

const DEV_DATABASE_URL = 'postgres://commissionos:commissionos@localhost:5433/commissionos';

// In production a missing DATABASE_URL must fail fast: silently connecting to
// a localhost dev database is far worse than refusing to boot.
if (!process.env.DATABASE_URL && process.env.NODE_ENV === 'production') {
  throw new Error('DATABASE_URL is required in production.');
}
const DATABASE_URL = process.env.DATABASE_URL || DEV_DATABASE_URL;

const int = (name, dflt) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

// Managed Postgres (RDS/Cloud SQL/Neon) requires TLS. Opt out only for local
// dev, where the server has no certificate.
const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(DATABASE_URL);
const ssl =
  process.env.PGSSLMODE === 'disable' || isLocal
    ? false
    : { rejectUnauthorized: process.env.PGSSL_NO_VERIFY !== 'true' };

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl,
  max: int('PGPOOL_MAX', 10),
  idleTimeoutMillis: int('PGPOOL_IDLE_MS', 30_000),
  // Never wait forever for a client: pool starvation must surface as an error
  // the request layer can turn into a 503, not as a hung request.
  connectionTimeoutMillis: int('PGPOOL_CONNECT_MS', 5_000),
  statement_timeout: int('PGSTATEMENT_TIMEOUT_MS', 30_000),
  query_timeout: int('PGQUERY_TIMEOUT_MS', 30_000),
  application_name: 'commissionos',
});

// A pool-level error (server restart, idle client killed) must not take the
// process down; pg emits these on idle clients.
pool.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ level: 'error', msg: 'pg pool error', error: String(err && err.message || err) }));
});

/** Run a single parameterized statement on a pooled client. */
function query(text, params) {
  return pool.query(text, params);
}

/**
 * Run fn(client) inside BEGIN/COMMIT, rolling back on any throw.
 * The client is always released back to the pool.
 */
async function withTransaction(fn) {
  const client = await pool.connect();
  let broken = null;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // The client may still be mid-transaction; destroy it rather than
      // returning it to the pool for the next borrower to inherit.
      broken = rollbackErr;
    }
    throw err;
  } finally {
    client.release(broken || undefined);
  }
}

/** True for a unique-violation error (used to turn races into clean replies). */
const isUniqueViolation = (err) => !!err && err.code === '23505';

/** End the pool (tests / clean process shutdown). */
function close() {
  return pool.end();
}

module.exports = { pool, query, withTransaction, close, isUniqueViolation };
