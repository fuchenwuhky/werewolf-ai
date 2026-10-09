/**
 * @file api-lifecycle.js - API 实例底层依赖初始化与会话绑定
 * @description 封装各领域 Store、调度器、持久化定时器及迁移任务的挂载装配。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ProfileStore, isValidId } = require('../profiles/catalog/store');
const { AnnotationStore } = require('../annotations/store');
const HistoryDisplays = require('../profiles/display/history-displays');
const LiveDisplays = require('../profiles/display/live-displays');
const PrivateDisplays = require('../profiles/display/private-displays');
const { HistoryCapabilities } = require('../profiles/display/history-capabilities');
const { ProfileMigration, readLegacyExperienceOwner } = require('../profiles/migration/migration');
const { AuthManager } = require('../platform/security/auth');
const { ModelConnection } = require('../ai/gateway/transport/model-connection');
const { GameCreationStore } = require('../platform/persistence/game-creation');
const { ExperienceStore } = require('../ai/learning/experience');
const { DeviceLedgerStore } = require('../ai/accounting/device/device-ledger');
const { RequestLedgerStore } = require('../ai/accounting/request-ledger');
const { BatchTranslationManager } = require('../translations/batch-manager');
const { ReviewJobStore } = require('../reviews/jobs');
const ReviewDisplays = require('../reviews/display-copy');
const { DecisionJournal } = require('../ai/context/journal');
const { keyBindingOf } = require('./constants');

/**
 * 初始化并装配 Api 实例的核心依赖库、存储仓与后台维护定时器
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} options 启动选项
 */
function initApiServices(api, options) {
  const {
    config,
    logger,
    noteTranslator,
    historyTranslator,
    privateTranslator,
    previewReviewTranslation,
    modelOperationBudgets,
  } = options;

  api.config = config;
  api.logger = logger;
  api.games = new Map();
  api.creations = new GameCreationStore(path.join(path.dirname(api.saveDir), 'create-requests'));
  api.experience = new ExperienceStore(api.saveDir, logger);
  api.deviceLedger = new DeviceLedgerStore(path.join(api.saveDir, 'device-ledger.json'));
  api.requestLedger = new RequestLedgerStore(path.join(api.saveDir, 'request-ledger'), { deviceLedger: api.deviceLedger });
  api.batchTranslation = new BatchTranslationManager({ deviceLedger: api.deviceLedger, logger: api.logger });
  api.reviewJobs = new ReviewJobStore(path.join(api.saveDir, 'review-jobs'));
  api.reviewRuntimeId = crypto.randomUUID();
  api.journalDir = path.join(api.saveDir, 'journal');
  api.journal = new DecisionJournal(api.journalDir, { enabled: api.config.get().journal !== false, logger });
  const pruned = api.journal.prune();
  if (pruned) api.logger.info('api', `决策 journal 清理了 ${pruned} 个过期文件`);
  if (!fs.existsSync(api.saveDir)) fs.mkdirSync(api.saveDir, { recursive: true });

  api._cleanupStaleTmp();
  api.profiles = new ProfileStore({ dataDir: path.dirname(api.saveDir), logger });
  api.annotations = new AnnotationStore({ profilesRoot: api.profiles.root, logger });
  api._noteTranslationJobs = new Set();
  api._noteTranslator = noteTranslator;
  api.historyDisplays = new HistoryDisplays.HistoryDisplayStore({ profilesRoot: api.profiles.root });
  api.liveDisplayCache = new LiveDisplays.LiveDisplayCache();
  api._historyTranslator = historyTranslator;
  api.privateDisplays = new PrivateDisplays.PrivateDisplayStore({ profilesRoot: api.profiles.root });
  api.privateDisplayCache = new LiveDisplays.LiveDisplayCache({
    isPublicHistoryEvent: PrivateDisplays.isPrivateDisplayEvent,
    projectPublicHistoryRow: PrivateDisplays.projectPrivateDisplayRow,
  });
  api._privateTranslator = privateTranslator;
  api.historyCapabilities = new HistoryCapabilities();
  api._historyTranslationJobs = new Set();
  api.reviewDisplays = new ReviewDisplays.ReviewDisplayStore(api.profiles.root);
  api._reviewTranslator = previewReviewTranslation;
  api._reviewTranslationJobs = new Set();
  api.defaultProfileId = null;
  api._legacyExpOwnerId = undefined;

  api._profileMigrationReady = (async () => {
    try {
      api.profileMigration = new ProfileMigration({ dataDir: path.dirname(api.saveDir), profilesStore: api.profiles, logger });
      const mig = await api.profileMigration.run();
      api.defaultProfileId = mig.defaultId;
      api._legacyExpOwnerId = mig.legacyExpOwnerId;
      if (mig.executed.length) {
        api.logger.info('api', `档案迁移完成：${mig.executed.join('/')}，默认档案 ${mig.defaultId}，存档打标 ${mig.tagged} 局`);
      }
    } catch (e) {
      api.logger.error('api', `档案迁移失败（进入兼容模式）: ${e.message}`);
      api.defaultProfileId = null;
    }
  })();

  api._rateBuckets = new Map();
  api.auth = new AuthManager({ logger });
  if (!api.config.get().keyBinding && (api.config.get().apiKey || (api.config.get().apiKeys || []).length)) {
    api.config.save({ keyBinding: keyBindingOf(api.config.get()) });
    api.logger.info('api', '已建立密钥-地址绑定（升级自动绑定）');
  }
  api.modelConnection = new ModelConnection(path.join(path.dirname(api.saveDir), 'connection-check.json'));
  api._modelOperations = new Set();
  api._modelOperationBudgets = modelOperationBudgets;
}

/**
 * 获取旧版全局经验所属的默认档案 ID
 *
 * @param {import('../api').Api} api API 服务器实例
 * @returns {string|null} 档案 ID
 */
function legacyExperienceOwnerId(api) {
  if (api._legacyExpOwnerId !== undefined) return api._legacyExpOwnerId;
  return (api._legacyExpOwnerId = readLegacyExperienceOwner(path.dirname(api.saveDir)));
}

/**
 * 获取或按需创建指定档案的专属经验池存储
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} ownerProfileId 档案 UUID
 * @returns {ExperienceStore} 经验池实例
 */
function experienceFor(api, ownerProfileId) {
  if (!isValidId(ownerProfileId)) return api.experience;
  if (ownerProfileId === legacyExperienceOwnerId(api)) return api.experience;
  if (!api._experienceByOwner) api._experienceByOwner = new Map();
  if (!api._experienceByOwner.has(ownerProfileId)) {
    api._experienceByOwner.set(ownerProfileId, new ExperienceStore(path.join(api.profiles.root, ownerProfileId), api.logger));
  }
  return api._experienceByOwner.get(ownerProfileId);
}

module.exports = {
  initApiServices,
  legacyExperienceOwnerId,
  experienceFor,
};

