'use strict';
/**
 * Append-only, per-project hash-chained audit ledger (Postgres).
 *
 * Chain math (unchanged from the SQLite demo):
 *   payload_sha256 = sha256(JSON.stringify({ summary, ...payload }))
 *   chain_sha256   = sha256(prev_sha256 + payload_sha256)
 *   genesis prev   = 64 zeros
 *
 * payload_json is stored as TEXT so the exact string that was hashed
 * round-trips byte-for-byte (JSONB would reorder keys and break verification).
 *
 * appendLedger takes a transaction client: ledger appends must happen INSIDE
 * the same transaction as the mutation they record (spec §7).
 */
const crypto = require('crypto');
const { query } = require('./db');

const GENESIS = '0'.repeat(64);

// Advisory-lock namespace for the ledger. pg_advisory_xact_lock(key1, key2)
// takes two int4s; key1 is this constant, key2 the project id, so appends
// serialize per project and never across projects.
const LEDGER_LOCK_NS = 0x1ed6e2;

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * Deterministic JSON: object keys sorted recursively, so an independent
 * verifier can recompute payload_sha256 from re-serialized data rather than
 * having to preserve our insertion order. (Existing rows still verify: the
 * exact hashed string is what is stored in payload_json.)
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

async function headFor(client, projectId) {
  const { rows } = await client.query(
    'SELECT chain_sha256 FROM ledger_event WHERE project_id = $1 ORDER BY ledger_seq DESC LIMIT 1',
    [projectId]
  );
  return rows.length ? rows[0].chain_sha256 : GENESIS;
}

/**
 * Append an event to the per-project hash-chained ledger.
 * client: transaction client from withTransaction(). payload: plain object;
 * summary: short human string; createdAt: optional ISO string or Date.
 * Returns the new chain head hash.
 *
 * Concurrency: the head read and the dependent insert must be atomic, or two
 * transactions read the same head and both chain off it — a permanent fork of
 * an append-only structure. A transaction-scoped advisory lock serializes
 * appends per project; it is released automatically on COMMIT/ROLLBACK. The
 * UNIQUE (project_id, prev_sha256) index added in migration 0004 is the
 * backstop if this is ever bypassed.
 */
async function appendLedger(client, projectId, eventKind, payload, summary, createdAt) {
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [LEDGER_LOCK_NS, projectId]);
  // summary last so a payload key named "summary" cannot shadow the argument.
  const payloadJson = canonicalJson({ ...payload, summary });
  const payloadHash = sha256(payloadJson);
  const prevHash = await headFor(client, projectId);
  const chainHash = sha256(prevHash + payloadHash);
  await client.query(
    `INSERT INTO ledger_event
      (project_id, event_kind, payload_json, payload_sha256, prev_sha256, chain_sha256, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      projectId,
      eventKind,
      payloadJson,
      payloadHash,
      prevHash,
      chainHash,
      createdAt || new Date().toISOString(),
    ]
  );
  return chainHash;
}

/**
 * Re-walk the chain for a project and verify integrity.
 * Streams in batches so a large project cannot materialize the whole ledger
 * in memory, and reports the ledger_seq of the first bad row — an operator
 * paged by a chain-verify failure needs to know *where* it broke.
 */
async function verifyChain(projectId, { batchSize = 2000 } = {}) {
  let prev = GENESIS;
  let entries = 0;
  let after = 0;
  const fail = (reason, seq) => ({ valid: false, entries, head: null, reason, failed_at_seq: seq });

  for (;;) {
    const { rows } = await query(
      `SELECT ledger_seq, payload_json, payload_sha256, prev_sha256, chain_sha256
         FROM ledger_event WHERE project_id = $1 AND ledger_seq > $2
        ORDER BY ledger_seq ASC LIMIT $3`,
      [projectId, after, batchSize]
    );
    if (!rows.length) break;
    for (const r of rows) {
      const seq = Number(r.ledger_seq);
      if (sha256(r.payload_json) !== r.payload_sha256) return fail('payload hash mismatch', seq);
      if (r.prev_sha256 !== prev) return fail('prev link mismatch', seq);
      if (sha256(r.prev_sha256 + r.payload_sha256) !== r.chain_sha256) return fail('chain hash mismatch', seq);
      prev = r.chain_sha256;
      entries++;
      after = seq;
    }
    if (rows.length < batchSize) break;
  }
  return { valid: true, entries, head: entries ? prev : GENESIS };
}

module.exports = { appendLedger, verifyChain, sha256, canonicalJson, GENESIS };
