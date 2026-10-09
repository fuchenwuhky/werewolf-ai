/** Durable, device-private creation intents. One profile/request UUID identifies one match. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;

function failure(code, errorCode, message) {
  return Object.assign(new Error(message), { code, errorCode });
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function identity(profileId, requestId) {
  if (!UUID.test(profileId || '') || !UUID.test(requestId || '')) {
    throw failure(400, 'CREATE_REQUEST_INVALID', 'Creation requires a profile UUID and a request UUID');
  }
  // ProfileStore UUIDs are case-sensitive. Do not resolve another profile by normalization.
  const id = String(requestId).toLowerCase();
  const gameId = 'g' + crypto.createHash('sha256').update(`${profileId}:${id}`).digest('hex').slice(0, 32);
  return { profileId, requestId: id, gameId };
}
function specification(body) {
  const spec = identity(body.profileId, body.requestId);
  // Creation input whitelist; arbitrary client metadata and credentials are excluded.
  const payload = {};
  for (const key of ['boardId', 'board', 'rules', 'mock', 'mySeat', 'myName', 'seed', 'contentLocale', 'expectedModelConfigRevision']) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  payload.players = Array.isArray(body.players) ? body.players.map(player => player && typeof player === 'object'
    ? Object.fromEntries(['name', 'isHuman', 'personality'].filter(key => player[key] !== undefined).map(key => [key, player[key]])) : player) : body.players;
  return { ...spec, fingerprint: crypto.createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex') };
}
function valid(record, spec) {
  return record?.schemaVersion === 1 && record.profileId === spec.profileId && record.requestId === spec.requestId
    && record.gameId === spec.gameId && HASH.test(record.fingerprint || '')
    && ['prepared', 'committed'].includes(record.state)
    && (record.state === 'committed' || (record.initialDoc?.game?.id === spec.gameId
      && record.initialDoc.ownerProfileId === spec.profileId && record.initialDoc.game.started === false
      && record.initialDoc.creationRequest?.fingerprint === record.fingerprint
      && typeof record.initialDoc.tokens?.god === 'string'));
}
class GameCreationStore {
  constructor(root, { io = fs } = {}) {
    this.root = root; this.io = io; this.queues = new Map();
    io.mkdirSync(root, { recursive: true });
  }
  file(spec) { return path.join(this.root, `${spec.gameId}.json`); }
  read(spec) {
    const file = this.file(spec);
    let raw;
    try { raw = this.io.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code !== 'ENOENT') throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Creation record cannot be read');
      try { raw = this.io.readFileSync(`${file}.pending`, 'utf8'); }
      catch (pendingError) {
        if (pendingError.code === 'ENOENT') return null;
        throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Pending creation record cannot be read');
      }
      // Recover complete interrupted writes; partial writes are NOT proof of absence.
    }
    let record;
    try { record = JSON.parse(raw); } catch (_) { /* Fail closed below. */ }
    if (!valid(record, spec)) throw failure(503, 'CREATE_RECORD_CORRUPT', 'Creation record needs recovery; no new match was created');
    return record;
  }
  write(record) {
    const file = this.file(record), pending = `${file}.pending`;
    try {
      this.io.writeFileSync(pending, JSON.stringify(record), { mode: 0o600 });
      this.io.renameSync(pending, file);
    } catch (_) {
      // Keep the interrupted intent: never interpret an uncertain write as "no prior attempt".
      throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Creation record could not be saved');
    }
  }
  prepare(spec, initialDoc) {
    const record = { schemaVersion: 1, ...spec, state: 'prepared', preparedAt: Date.now(), initialDoc };
    if (!valid(record, spec)) throw failure(500, 'CREATE_RECORD_CORRUPT', 'Invalid initial creation snapshot');
    this.write(record); return record;
  }
  commit(record) {
    const { initialDoc, ...metadata } = record;
    this.write({ ...metadata, state: 'committed' });
  }
  serialize(spec, operation) {
    const key = spec.gameId;
    const prior = this.queues.get(key) || Promise.resolve();
    const current = prior.catch(() => {}).then(operation);
    this.queues.set(key, current);
    return current.finally(() => { if (this.queues.get(key) === current) this.queues.delete(key); });
  }
}
module.exports = { GameCreationStore, identity, specification, failure };
