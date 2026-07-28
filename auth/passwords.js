'use strict';
/**
 * Password hashing helpers (node:crypto scrypt, no external deps).
 * Stored format: "<salt_hex>:<hash_hex>" (64-byte scrypt hash, 16-byte salt).
 * Used by seed.js today; the auth middleware (next stage) reuses this file.
 */
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const KEYLEN = 64;

// Cost parameters are stored *with* each hash ("scrypt$N$r$p$salt$hash") so
// they can be raised later without invalidating existing credentials: verify
// uses the parameters the hash was made with, and any hash not written at the
// current cost is reported by needsRehash().
const PARAMS = { N: 1 << 15, r: 8, p: 1 };
const MAXMEM = 256 * 1024 * 1024; // N=32768,r=8 needs >the 32MB default

/** Async so a login never blocks the event loop for the whole scrypt cost. */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const { N, r, p } = PARAMS;
  const hash = await scrypt(password, salt, KEYLEN, { N, r, p, maxmem: MAXMEM });
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function parseStored(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length === 6 && parts[0] === 'scrypt') {
    const [, N, r, p, saltHex, hashHex] = parts;
    return { N: Number(N), r: Number(r), p: Number(p), saltHex, hashHex };
  }
  // Legacy "<salt>:<hash>" at node's scrypt defaults.
  const legacy = stored.split(':');
  if (legacy.length === 2 && legacy[0] && legacy[1]) {
    return { N: 16384, r: 8, p: 1, saltHex: legacy[0], hashHex: legacy[1] };
  }
  return null;
}

async function verifyPassword(password, stored) {
  const parsed = parseStored(stored);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.hashHex, 'hex');
  if (expected.length !== KEYLEN) return false;
  const actual = await scrypt(password, Buffer.from(parsed.saltHex, 'hex'), KEYLEN, {
    N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAXMEM,
  });
  return crypto.timingSafeEqual(actual, expected);
}

/** True when `stored` was produced at a weaker cost than the current policy. */
function needsRehash(stored) {
  const parsed = parseStored(stored);
  if (!parsed) return true;
  return parsed.N !== PARAMS.N || parsed.r !== PARAMS.r || parsed.p !== PARAMS.p;
}

module.exports = { hashPassword, verifyPassword, needsRehash, PARAMS };
