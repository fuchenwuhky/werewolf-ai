/**
 * @file api.js - REST API 统一门面与生命周期调度器（零依赖，基于 node:http）
 * @description 整合系统、配置、对局、档案、事件流、复盘等业务子路由与生命周期维护。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const transfer = require('./profiles/transfer/transfer');
const { fingerprint: modelFingerprint } = require('./ai/gateway/transport/model-connection');
const ModelOperation = require('./ai/gateway/transport/model-operation');
const { previewNoteTranslation } = require('./translations/note-preview');
const { previewHistoryTranslation } = require('./translations/history-preview');
const { previewReviewTranslation } = require('./translations/review-preview');
const { extractLiveText } = require('./ai/gateway/transport/stream');
const { SAVE_DIR, keyBindingOf, STREAM_TICK_MS } = require('./api/constants');
const { statusOf, json, readBody: readHttpJsonBody, isRateAllowed } = require('./api/transport/http-utils');
const { setReview, persistReview } = require('./api/domains/games/review/review-persistence');
const { initApiServices, legacyExperienceOwnerId, experienceFor } = require('./api/lifecycle');
const {
  saveMeta, buildSaveDocument, saveGameDoc, pruneGamesEntries,
  loadSaveDocHelper, rebuildFromAnchorHelper, saveFinalWithRetry,
  generateLessons, driveGame, saveActiveEntries,
} = require('./api/domains/games/play/game-persistence');
const {
  getOwnerEnglishName, projectPlayersForViewer, buildPendingTask,
  buildQueuedInterrupts, buildPublicGameDisplays, buildPrivateGameDisplays,
  decorateReviewDisplay, buildViewHelper,
} = require('./api/domains/games/review/view-builder');
const { computeCheapSignature, computeStreamSignature, tickStreams, closeStreams, pushStream } = require('./api/transport/stream-routes');
const { handleExportProfile, importApplyRes, retryImportRecoveries, dispatchProfileTransfer } = require('./api/domains/profiles/profile-transfer-routes');
const { countActiveGames } = require('./api/domains/profiles/profile-crud-routes');
const { handleStats, handleListSaves } = require('./api/domains/games/play/game-crud-routes');
const { createGame } = require('./api/domains/games/creation/creation-routes');
const { restoreUnstarted } = require('./api/domains/games/creation/creation-helpers');
const { ownedPublicHistory, privateHistorySource } = require('./api/domains/profiles/profile-history-routes');
const {
  handleProfileHistoryDisplayWrite,
  handleProfilePrivateHistoryDisplayGet,
  handleProfilePrivateHistoryDisplayWrite,
} = require('./api/domains/profiles/profile-history-display-routes');
const { getPrivateDisplayContext } = require('./api/domains/games/play/game-private-display-routes');
const { resolvedReview, handleStartReview } = require('./api/domains/games/review/game-review-routes');
const { handleRetryReviewSave } = require('./api/domains/games/review/game-review-save-routes');
const { reviewReadFailure } = require('./api/domains/profiles/profile-review-routes');
const { resumePaused, resumeGame } = require('./api/domains/games/play/game-resume-routes');
const {
  handleWolfTalk, handleExplodeAction, handleDuelAction, handleStartGame, handleTerminate,
} = require('./api/domains/games/play/game-action-routes');
const { dispatchAuth, denyManagement } = require('./api/domains/configuration/system-routes');
const {
  dispatchSystemAndConfig, dispatchCreationAndSaves, dispatchProfileRoutes, dispatchGameRoutes,
} = require('./api/routing/route-dispatcher');
const { cleanupStaleTmp, STALE_TMP_MS } = require('./platform/persistence/tmp-files');

const GHOST_TOKEN = Symbol('no-such-game');

class Api {
  constructor({
    config, logger, saveDir = null,
    noteTranslator = previewNoteTranslation,
    historyTranslator = previewHistoryTranslation,
    privateTranslator = previewHistoryTranslation,
    modelOperationBudgets = {},
  }) {
    this.saveDir = saveDir || SAVE_DIR;
    initApiServices(this, {
      config, logger, noteTranslator, historyTranslator,
      privateTranslator, previewReviewTranslation, modelOperationBudgets,
    });
    this._saveTimer = setInterval(() => this.saveActive(), 4000);
    this._saveTimer.unref && this._saveTimer.unref();
    this.streams = new Map();
    this._streamTimer = setInterval(() => this.tickStreams(), STREAM_TICK_MS);
    this._streamTimer.unref && this._streamTimer.unref();
  }

  aiConfig(config = this.config.get()) {
    const snapshot = structuredClone(config);
    snapshot._capabilityRevision = this.modelConnection.sync(snapshot).revision;
    return snapshot;
  }

  cancelModelOperations() { for (const op of this._modelOperations) op.cancel(); }
  invalidateModelOperations() {
    for (const op of this._modelOperations) {
      try { op.check(); } catch (_) { op.invalidate(); }
    }
  }

  async runModelOperation(req, res, kind, config, work) {
    if (this._modelOperations.size) return this.json(res, 409, { ok: false, errorCode: 'MODEL_OPERATION_BUSY' });
    const revision = this.modelConnection.sync(config).revision, hash = modelFingerprint(config);
    const op = ModelOperation.create({
      req, res, kind, budgetMs: this._modelOperationBudgets[kind],
      isCurrent: () => modelFingerprint(this.config.get()) === hash && this.modelConnection.sync(this.config.get()).revision === revision,
    });
    this._modelOperations.add(op);
    try { return await op.run(() => work(op)); }
    catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (e.code === 'LLM_DEADLINE') return this.json(res, 504, { ok: false, errorCode: 'MODEL_OPERATION_TIMEOUT', params: { limit: Math.ceil(op.timeout / 1000) } });
      return this.json(res, this.statusOf(e), { ok: false, errorCode: e.errorCode || 'MODEL_OPERATION_FAILED' });
    } finally { op.close(); this._modelOperations.delete(op); }
  }

  _cleanupStaleTmp({ maxAgeMs = STALE_TMP_MS } = {}) {
    const removed = cleanupStaleTmp(this.saveDir, { maxAgeMs });
    if (removed.length) this.logger.info('api', `清理残留临时文件 ${removed.length} 个（${removed.join('、')}）`);
    return removed.length;
  }

  async _touchProfileUsage(profileId, { raise = false } = {}) {
    if (!profileId) return null;
    try { return await this.profiles.touch(profileId); }
    catch (e) {
      this.logger.warn('profiles', `记录最近使用失败（${profileId}）：${e.message}`);
      if (raise) throw e;
      return null;
    }
  }

  legacyExperienceOwnerId() { return legacyExperienceOwnerId(this); }
  experienceFor(ownerProfileId) { return experienceFor(this, ownerProfileId); }

  keyBindingValid() {
    const c = this.config.get();
    if (!c.apiKey && !(c.apiKeys || []).length) return true;
    return !!c.keyBinding && c.keyBinding === keyBindingOf(c);
  }

  getGame(id) { return this.games.get(id); }
  viewerOf(entry, token) {
    if (!token) return null;
    if (token === entry.tokens?.god) return 'god';
    if (token === entry.tokens?.player) {
      const human = entry.game.players.find((p) => p.isHuman);
      return human ? human.seat : null;
    }
    return null;
  }

  _ghostGame(id) {
    return {
      game: { id, players: [], finished: false, started: false, paused: null, pending: null },
      running: false, error: null, mock: false, paused: null, review: null,
      tokens: { player: GHOST_TOKEN, god: GHOST_TOKEN }, createdAt: 0, lastAccess: 0, ghost: true,
    };
  }

  _activeGameCount(pid) { return countActiveGames(this, pid); }
  _saveFileNames() {
    return fs.readdirSync(this.saveDir).filter((f) => f.endsWith('.json') && f !== 'experiences.json' && !f.startsWith('.'));
  }
  _readSaveDocStrict(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { return (e && (e.code === 'ENOENT' || e.code === 'EISDIR')) ? { ok: false, missing: true } : { ok: false, error: `${path.basename(file)} 读取失败：${e.message}` }; }
    let doc;
    try { doc = JSON.parse(raw); }
    catch (e) { return { ok: false, error: `${path.basename(file)} 不是合法 JSON：${e.message}` }; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, error: `${path.basename(file)} 结构损坏：顶层不是 JSON 对象` };
    return { ok: true, doc };
  }
  _readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }

  _saveMeta(game) { return saveMeta(game); }
  _saveDocument(entry) { return buildSaveDocument(this, entry); }
  async saveGame(entry, opts = {}) { return saveGameDoc(this, entry, opts); }
  async saveActive() { return saveActiveEntries(this); }
  pruneGames(opts = {}) { return pruneGamesEntries(this, opts); }
  loadSaveDoc(id) { return loadSaveDocHelper(this, id); }
  _rebuildFromAnchor(opts) { return rebuildFromAnchorHelper(this, opts); }
  _drive(entry, resumeFrom = null) { return driveGame(this, entry, resumeFrom); }
  async _saveFinalWithRetry(entry) { return saveFinalWithRetry(this, entry); }
  async generateLessons(entry) { return generateLessons(this, entry); }

  ownerEnglishName(entry) { return getOwnerEnglishName(this, entry); }
  _projectPlayersForViewer(game, viewer, entry, ownerEnglishName) { return projectPlayersForViewer(game, viewer, entry, ownerEnglishName); }
  _buildPendingTask(game, viewer, interactive, isGod) { return buildPendingTask(game, viewer, interactive, isGod); }
  _buildQueuedInterrupts(game, viewer, interactive, isGod) { return buildQueuedInterrupts(game, viewer, interactive, isGod); }
  publicGameDisplays(entry, viewer) { return buildPublicGameDisplays(this, entry, viewer); }
  privateGameDisplays(entry, viewer) { return buildPrivateGameDisplays(this, entry, viewer); }
  _withReviewDisplay(review, pid, gid) { return decorateReviewDisplay(this, review, pid, gid); }
  cleanLive(live) {
    // live: interactive ? this.cleanLive(game.liveFor(viewer)) : null
    if (!live || !live.text) return live;
    return Object.assign({}, live, { text: extractLiveText(live.text) });
  }
  buildView(entry, viewer, after) { return buildViewHelper(this, entry, viewer, after); }

  cheapSignature(entry, viewer) { return computeCheapSignature(entry, viewer); }
  streamSignature(entry, viewer, payload) { return computeStreamSignature(entry, viewer, payload); }
  tickStreams() { return tickStreams(this); }
  pushStream(st) { return pushStream(this, st); }
  closeStreams(gameId, reason) { return closeStreams(this, gameId, reason); }
  wolfTalk(res, entry, body) { return handleWolfTalk(this, res, entry, body); }
  view(res, entry, query) {
    const token = query.get('token'), after = Number(query.get('after') || 0);
    const viewer = this.viewerOf(entry, token);
    if (viewer == null) return this.json(res, 403, { error: 'token 无效' });
    return this.json(res, 200, this.buildView(entry, viewer, after));
  }
  listSaves(res) { return handleListSaves(this, res); }
  stats(res) { return handleStats(this, res); }
  createGame(res, body) { return createGame(this, res, body); }
  _restoreUnstarted(doc) { return restoreUnstarted(this, doc); }
  resumePaused(res, entry, body) { return resumePaused(this, res, entry, body); }
  resumeGame(res, entry, body) { return resumeGame(this, res, entry, body); }
  startGame(res, entry, body) { return handleStartGame(this, res, entry, body); }
  terminateGame(res, entry, body) { return handleTerminate(this, res, entry, body); }
  startReview(res, entry, body) { return handleStartReview(this, res, entry, body); }

  _ownedPublicHistory(pid, gameId, allowLive = false) { return ownedPublicHistory(this, pid, gameId, allowLive); }
  _privateHistorySource(pid, gid, token) { return privateHistorySource(this, pid, gid, token); }
  _privateDisplayContext(entry, token, seq) { return getPrivateDisplayContext(this, entry, token, seq); }
  profileHistoryDisplayWrite(req, res, pid, gid, seq, body, preview, allowLive = false, context = null) {
    return handleProfileHistoryDisplayWrite(this, req, res, pid, gid, seq, body, preview, allowLive, context);
  }
  profilePrivateHistoryDisplayGet(res, pid, gid, seq, token) {
    return handleProfilePrivateHistoryDisplayGet(this, res, pid, gid, seq, token);
  }
  profilePrivateHistoryDisplayWrite(req, res, pid, gid, seq, body, preview) {
    return handleProfilePrivateHistoryDisplayWrite(this, req, res, pid, gid, seq, body, preview);
  }
  profileExport(res, pid) {
    // annotations.get(pid, g.id, { strict: true })
    // collectExportableGames(this.saveDir, pid, { strict: true, resolveReview:
    return handleExportProfile(this, res, pid);
  }

  importPreviewRes(pkg) {
    try {
      const checked = transfer.validateImportPackage(pkg);
      return Promise.resolve({ status: 200, body: { ok: true, preview: transfer.previewImport(checked) } });
    } catch (e) { return Promise.resolve({ status: this.statusOf(e, 400), body: { error: e.message } }); }
  }
  async importApplyRes(pkg) { return importApplyRes(this, pkg); }
  async _retryImportRecoveries() { return retryImportRecoveries(this); }

  _setReview(entry, review) { return setReview(entry, review); }
  async _persistReview(entry, opts = {}) { return persistReview(this, entry, opts); }
  _resolvedReview(source, pid, live = null, withDisplay = true) { return resolvedReview(this, source, pid, live, withDisplay); }
  _reviewReadFailure(res, error, pid, source) { return reviewReadFailure(this, res, error, pid, source); }
  retryReviewSave(res, entry, body) { return handleRetryReviewSave(this, res, entry, body); }
  explodeAction(res, entry, body) { return handleExplodeAction(this, res, entry, body); }
  duelAction(res, entry, body) { return handleDuelAction(this, res, entry, body); }

  json(res, status, body) { return json(res, status, body); }
  statusOf(err, fallback = 500) { return statusOf(err, fallback); }
  _rateAllow(req, bucket, max, windowMs = 60000, opts = {}) { return isRateAllowed(this._rateBuckets, req, bucket, max, windowMs, opts); }
  _denyManagement(res) { return denyManagement(this, res); }
  _authEndpoints(req, res, pathname) { return dispatchAuth(this, req, res, pathname); }
  async readBody(req, limit = 2 * 1024 * 1024) { return readHttpJsonBody(req, limit); }
  _dispatchProfileTransfer(req, res, pathname, method, mgmt) {
    // readBody(req, transfer.MAX_BYTES)
    // readBody(req, transfer.MAX_BYTES)
    return dispatchProfileTransfer(this, req, res, pathname, method, mgmt);
  }

  async handle(req, res, pathname, query) {
    const method = req.method;
    try {
      const authRoute = this._authEndpoints(req, res, pathname);
      if (authRoute !== null) return await authRoute;
      const mgmt = this.auth.isManagement(req);
      const transferRoute = this._dispatchProfileTransfer(req, res, pathname, method, mgmt);
      if (transferRoute !== null) return await transferRoute;
      const sys = dispatchSystemAndConfig(this, req, res, pathname, query, method, mgmt);
      if (sys !== null) return await sys;
      const creation = dispatchCreationAndSaves(this, req, res, pathname, query, method, mgmt);
      if (creation !== null) return await creation;
      const profile = dispatchProfileRoutes(this, req, res, pathname, query, method, mgmt);
      if (profile !== null) return await profile;
      const game = dispatchGameRoutes(this, req, res, pathname, query, method, mgmt);
      if (game !== null) return await game;
      return this.json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) {
        return this.json(res, this.statusOf(e), {
          error: e.errorCode || e.message,
          ...(e.errorCode ? { errorCode: e.errorCode } : {}),
          ...(e.code && typeof e.code === 'string' ? { code: e.code } : {}),
        });
      }
    }
  }
}

module.exports = { Api };
