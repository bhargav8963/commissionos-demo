'use strict';
const crypto = require('crypto');
const { db } = require('./db');

const GENESIS = '0'.repeat(64);

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function headFor(projectId) {
  const row = db
    .prepare(
      'SELECT chain_sha256 FROM ledger_event WHERE project_id = ? ORDER BY ledger_seq DESC LIMIT 1'
    )
    .get(projectId);
  return row ? row.chain_sha256 : GENESIS;
}

/**
 * Append an event to the per-project hash-chained ledger.
 * Must be called inside (or as) a transaction when part of a larger mutation.
 * payload: plain object; summary: short human string; createdAt optional ISO.
 */
function appendLedger(projectId, eventKind, payload, summary, createdAt) {
  const payloadJson = JSON.stringify({ summary, ...payload });
  const payloadHash = sha256(payloadJson);
  const prevHash = headFor(projectId);
  const chainHash = sha256(prevHash + payloadHash);
  db.prepare(
    `INSERT INTO ledger_event
      (project_id, event_kind, payload_json, payload_sha256, prev_sha256, chain_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    projectId,
    eventKind,
    payloadJson,
    payloadHash,
    prevHash,
    chainHash,
    createdAt || new Date().toISOString()
  );
  return chainHash;
}

/** Re-walk the whole chain for a project and verify integrity. */
function verifyChain(projectId) {
  const rows = db
    .prepare(
      'SELECT payload_json, payload_sha256, prev_sha256, chain_sha256 FROM ledger_event WHERE project_id = ? ORDER BY ledger_seq ASC'
    )
    .all(projectId);
  let prev = GENESIS;
  for (const r of rows) {
    if (sha256(r.payload_json) !== r.payload_sha256) {
      return { valid: false, entries: rows.length, head: null, reason: 'payload hash mismatch' };
    }
    if (r.prev_sha256 !== prev) {
      return { valid: false, entries: rows.length, head: null, reason: 'prev link mismatch' };
    }
    const expect = sha256(r.prev_sha256 + r.payload_sha256);
    if (expect !== r.chain_sha256) {
      return { valid: false, entries: rows.length, head: null, reason: 'chain hash mismatch' };
    }
    prev = r.chain_sha256;
  }
  return { valid: true, entries: rows.length, head: rows.length ? rows[rows.length - 1].chain_sha256 : GENESIS };
}

module.exports = { appendLedger, verifyChain, sha256, GENESIS };
