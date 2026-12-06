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
 * 顺序约定（三步不可交换）：① 先把 `config`/`logger` 落到 api 上，后面所有仓储、展示层
 * 与日志都依赖它们；② 装配存储仓与展示层（内含保存目录创建、陈旧临时文件清理）；
 * ③ 启动后台档案迁移，再装配鉴权／限流／模型连接。本函数不返回实例：所有产物都挂在
 * 传入的 api 对象上。同一 api 实例只应初始化一次（幂等性由调用方保证）。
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
  initApiStores(api);
  initApiDisplays(api, { noteTranslator, historyTranslator, privateTranslator, previewReviewTranslation });
  startProfileMigration(api);
  initApiSecurity(api, modelOperationBudgets);
}

/**
 * 装配第一层：对局内存表、各类账本／作业存储仓与决策 journal
 *
 * 副作用约定：保存目录不存在时递归创建；启动时清理上次运行遗留的陈旧临时文件；
 * journal 的过期文件清理结果只记日志，清理失败不影响启动继续。
 *
 * @param {import('../api').Api} api API 服务器实例
 */
function initApiStores(api) {
  api.games = new Map();
  api.creations = new GameCreationStore(path.join(path.dirname(api.saveDir), 'create-requests'));
  api.experience = new ExperienceStore(api.saveDir, api.logger);
  api.deviceLedger = new DeviceLedgerStore(path.join(api.saveDir, 'device-ledger.json'));
  api.requestLedger = new RequestLedgerStore(path.join(api.saveDir, 'request-ledger'), { deviceLedger: api.deviceLedger });
  api.batchTranslation = new BatchTranslationManager({ deviceLedger: api.deviceLedger, logger: api.logger });
  api.reviewJobs = new ReviewJobStore(path.join(api.saveDir, 'review-jobs'));
  api.reviewRuntimeId = crypto.randomUUID();
  api.journalDir = path.join(api.saveDir, 'journal');
  api.journal = new DecisionJournal(api.journalDir, { enabled: api.config.get().journal !== false, logger: api.logger });
  const pruned = api.journal.prune();
  if (pruned) api.logger.info('api', `决策 journal 清理了 ${pruned} 个过期文件`);
  if (!fs.existsSync(api.saveDir)) fs.mkdirSync(api.saveDir, { recursive: true });

  api._cleanupStaleTmp();
}

/**
 * 装配第二层：档案／批注／展示层存储与三类翻译作业集合
 *
 * 约定：展示层（历史、私密、复盘）全部挂在档案根目录之下，具体读盘由各自 Store 负责；
 * `_*Translator` 与 `_*TranslationJobs` 只是会话级绑定，进程重启后队列不保留。
 * `defaultProfileId` 先置 null、`_legacyExpOwnerId` 先置 undefined，由迁移任务稍后回填。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {{noteTranslator: object, historyTranslator: object, privateTranslator: object, previewReviewTranslation: object}} translators 各领域翻译器集合
 */
function initApiDisplays(api, { noteTranslator, historyTranslator, privateTranslator, previewReviewTranslation }) {
  api.profiles = new ProfileStore({ dataDir: path.dirname(api.saveDir), logger: api.logger });
  api.annotations = new AnnotationStore({ profilesRoot: api.profiles.root, logger: api.logger });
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
}

/**
 * 启动档案迁移（后台异步任务，不阻塞启动）
 *
 * 约定：迁移结果回填 `api.defaultProfileId` 与 `api._legacyExpOwnerId`；执行过的迁移步骤
 * 记一条 info 日志。迁移失败**不抛出**，只把默认档案置空并记 error 日志，让上层以
 * "兼容模式"继续服务。完成信号通过 `api._profileMigrationReady` 这个 Promise 暴露，
 * 需要读档案的请求可以等它；本函数同步返回，不等待迁移结束。
 *
 * @param {import('../api').Api} api API 服务器实例
 */
function startProfileMigration(api) {
  // 迁移是启动期唯一的长任务：用立即执行的异步 IIFE 启动，并把 Promise 挂到 api 上供后续按需等待
  api._profileMigrationReady = (async () => {
    try {
      api.profileMigration = new ProfileMigration({ dataDir: path.dirname(api.saveDir), profilesStore: api.profiles, logger: api.logger });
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
}

/**
 * 装配第三层：限流桶、管理鉴权、密钥-地址绑定与模型连接检查
 *
 * 约定：限流桶是进程内 Map，重启即清空；首次启动发现"已配置密钥但没有绑定指纹"时
 * 自动写入绑定（老用户升级路径），已有绑定时一律不改动用户配置。
 * `_modelOperations` 与 `_modelOperationBudgets` 是运行期模型操作的并发记账位。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} modelOperationBudgets 模型操作的并发预算表
 */
function initApiSecurity(api, modelOperationBudgets) {
  api._rateBuckets = new Map();
  api.auth = new AuthManager({ logger: api.logger });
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

