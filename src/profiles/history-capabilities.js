'use strict';
const crypto = require('node:crypto');
const { fail } = require('./history-displays');
const TTL_MS = 5 * 60 * 1000, MAX_LEASES = 128;
const digest = token => crypto.createHash('sha256').update(token).digest('hex');

/** Read/edit history leases are not live game tokens. Nothing is persisted or grants engine actions. */
class HistoryCapabilities {
  constructor({ clock = Date.now } = {}) { this.clock = clock; this.leases = new Map(); }
  issue({ profileId, gameId, scope, sourceIdentity }) {
    const now = this.clock();
    for (const [key, lease] of this.leases) if (lease.expiresAt <= now) this.leases.delete(key);
    if (this.leases.size >= MAX_LEASES) throw fail(429, 'HISTORY_PRIVATE_ACCESS_LIMIT');
    const token = crypto.randomBytes(32).toString('base64url'), expiresAt = now + TTL_MS;
    this.leases.set(digest(token), { profileId, gameId, scope, sourceIdentity, expiresAt });
    return { token, viewerScope: scope, expiresAt };
  }
  read(token, profileId, gameId) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    const key = digest(token), lease = this.leases.get(key);
    if (!lease || lease.profileId !== profileId || lease.gameId !== gameId) throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    if (lease.expiresAt <= this.clock()) { this.leases.delete(key); throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED'); }
    return lease;
  }
  revoke(token, profileId, gameId) {
    try { this.read(token, profileId, gameId); this.leases.delete(digest(token)); } catch (_) { /* Idempotent, no existence oracle. */ }
  }
}
module.exports = { HistoryCapabilities, TTL_MS, MAX_LEASES };
