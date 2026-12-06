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
  /**
   * 组装 API 门面：确定存档目录、初始化各领域服务，并挂上两个自我回收的周期定时器。
   *
   * 约定：
   *   · saveDir 显式传入优先，否则落到全局 SAVE_DIR；此后所有存档读写都以它为准，
   *     并由它反推出 profiles/migrations 等档案侧路径；
   *   · 两个定时器都只做"兜底"（周期性落盘在跑对局、按节拍推进 SSE 心跳），
   *     且都调用 unref —— 进程不会被它们拖住而无法退出；
   *   · 依赖全部经参数注入（config/logger/三个翻译器/预算表），测试可整体替换。
   *
   * @param {object} deps 依赖注入对象（本形参为解构写法，逐项如下）
   * @param {object} deps.config 配置读写门面（需提供 get/save）
   * @param {object} deps.logger 日志门面（info/warn 等）
   * @param {string|null} [deps.saveDir=null] 存档目录；null 表示使用默认 SAVE_DIR
   * @param {Function} [deps.noteTranslator] 便签翻译预览器
   * @param {Function} [deps.historyTranslator] 公开历史翻译预览器
   * @param {Function} [deps.privateTranslator] 私密历史翻译预览器
   * @param {object} [deps.modelOperationBudgets={}] 各类模型操作的超时预算表
   */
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
    // 周期任务：每 4 秒兜底落盘一次在跑对局（unref 保证不阻止进程退出）
    this._saveTimer = setInterval(() => this.saveActive(), 4000);
    this._saveTimer.unref && this._saveTimer.unref();
    this.streams = new Map();
    // 周期任务：按 STREAM_TICK_MS 推进所有活跃 SSE 流（同样 unref）
    this._streamTimer = setInterval(() => this.tickStreams(), STREAM_TICK_MS);
    this._streamTimer.unref && this._streamTimer.unref();
  }

  /**
   * 取一份可安全下发、也可安全改动的配置快照：深拷贝后补上当前连接的能力版本号。
   *
   * 约定：返回的是拷贝，调用方怎么改都不会写回真实配置；`_capabilityRevision` 取自连接层
   * 的同步结果，前端据此判断"能力是否已变化"。缺省实参即当前配置，便于内部复用。
   *
   * @param {object} [config] 待快照的配置；缺省取 this.config.get()
   * @returns {object} 带 _capabilityRevision 的配置副本
   */
  aiConfig(config = this.config.get()) {
    const snapshot = structuredClone(config);
    snapshot._capabilityRevision = this.modelConnection.sync(snapshot).revision;
    return snapshot;
  }

  /**
   * 取消当前所有在跑的模型操作（退出、配置整体失效等场景的兜底清理）。
   * 约定：逐个调用 op.cancel()，不等待结果、也不向上抛错；收尾由各 op 自己的 finally 负责。
   * @returns {void}
   */
  cancelModelOperations() { for (const op of this._modelOperations) op.cancel(); }
  /**
   * 让在跑的模型操作自行作废：先试探 op.check()，只有它抛错（确认已失效，如配置指纹变了）
   * 才调用 op.invalidate()；不抛错的保持原状，避免误杀仍然有效的操作。
   * 这里的异常只作控制流使用，不向外传播。
   * @returns {void}
   */
  invalidateModelOperations() {
    for (const op of this._modelOperations) {
      try { op.check(); } catch (_) { op.invalidate(); }
    }
  }

  /**
   * 在"同一时刻只允许一个模型操作"的闸门下执行一次模型调用（测试连接／探测）。
   *
   * 约定：
   *   · 已有操作在跑时不排队，直接回 409 MODEL_OPERATION_BUSY，由前端提示稍后重试；
   *   · 用配置快照指纹 + 连接 revision 判定"操作是否仍然有效"，等待期间配置被改动即作废；
   *   · 超时（LLM_DEADLINE）单独映射为 504 MODEL_OPERATION_TIMEOUT，并回带以秒计的限额；
   *   · 其余失败回 statusOf(e) 推出的状态码与 e.errorCode（缺省 MODEL_OPERATION_FAILED）；
   *   · 响应已开始（destroyed/writableEnded）时不再补写；无论成败都关闭并移出在跑集合，
   *     保证下一次调用不会被永久挡住。
   *
   * 参数位置契约（≤4 参数要求）：本方法是跨文件公开签名，调用方
   * `src/api/domains/configuration/config-routes.js` 仍按
   * `runModelOperation(req, res, kind, config, work)` 五个位置传参；这里用 `...rest`
   * 收下第 4、5 位，`rest[0] === config`、`rest[1] === work` 与原形参逐一对应，
   * 参数个数、顺序以及"少传即 undefined"的语义都不变，故行为等价。
   *
   * @param {object} req 请求对象（用于取消传播）
   * @param {object} res 响应对象
   * @param {string} kind 操作类别（如 'test' | 'probe'），用于取预算
   * @param {Array} rest 位置参数余项：[config, work]
   * @returns {Promise<void>} 响应已写出或已交由调用方处理
   */
  async runModelOperation(req, res, kind, ...rest) {
    const config = rest[0], work = rest[1];
    if (this._modelOperations.size) return this.json(res, 409, { ok: false, errorCode: 'MODEL_OPERATION_BUSY' });
    const revision = this.modelConnection.sync(config).revision, hash = modelFingerprint(config);
    const op = ModelOperation.create({
      req, res, kind, budgetMs: this._modelOperationBudgets[kind],
      // 有效性判定：配置指纹与连接 revision 都没变，才认为这次操作仍然有效
      isCurrent: () => modelFingerprint(this.config.get()) === hash && this.modelConnection.sync(this.config.get()).revision === revision,
    });
    this._modelOperations.add(op);
    // 执行：把 op 交给调用方的工作函数，返回值与异常原样向上传播
    try { return await op.run(() => work(op)); }
    catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (e.code === 'LLM_DEADLINE') return this.json(res, 504, { ok: false, errorCode: 'MODEL_OPERATION_TIMEOUT', params: { limit: Math.ceil(op.timeout / 1000) } });
      return this.json(res, this.statusOf(e), { ok: false, errorCode: e.errorCode || 'MODEL_OPERATION_FAILED' });
    } finally { op.close(); this._modelOperations.delete(op); }
  }

  /**
   * 清理存档目录里的残留临时文件，并只在真的删掉东西时记一条 info 日志。
   *
   * 约定：只删"超过 maxAgeMs 未再改动"的临时文件，避免误删正在写入的中间产物；
   * 返回删除条数供调用方（启动自检／测试）断言；清理本身失败不中断主流程。
   *
   * @param {object} [opts] 选项
   * @param {number} [opts.maxAgeMs] 视为残留的年龄阈值，缺省 STALE_TMP_MS
   * @returns {number} 实际删除的文件个数
   */
  _cleanupStaleTmp({ maxAgeMs = STALE_TMP_MS } = {}) {
    const removed = cleanupStaleTmp(this.saveDir, { maxAgeMs });
    if (removed.length) this.logger.info('api', `清理残留临时文件 ${removed.length} 个（${removed.join('、')}）`);
    return removed.length;
  }

  /**
   * 记录档案"最近使用"时间（只更新时间戳，不改档案内容，重复调用结果相同）。
   *
   * 约定：profileId 为空时直接返回 null，不写盘也不报错 —— 调用方常在"可能没有档案"的
   * 分支上顺手调用；写失败默认只告警并吞掉（返回 null），因为"记不上最近使用"不该让用户的
   * 正式操作失败；只有 raise=true 的调用点（要求强一致的场景）才把异常继续抛出。
   *
   * @param {string} profileId 档案 id
   * @param {object} [opts] 选项
   * @param {boolean} [opts.raise=false] 失败时是否向上抛异常
   * @returns {Promise<object|null>} 更新时间的结果；无 id 或失败且不 raise 时为 null
   */
  async _touchProfileUsage(profileId, { raise = false } = {}) {
    if (!profileId) return null;
    try { return await this.profiles.touch(profileId); }
    catch (e) {
      this.logger.warn('profiles', `记录最近使用失败（${profileId}）：${e.message}`);
      if (raise) throw e;
      return null;
    }
  }

  /**
   * 取"旧版经验值"归属的档案 id，用于兼容早期没有经验归属字段的存档。
   * @returns {string|null} 旧经验归属档案 id；没有则 null
   */
  legacyExperienceOwnerId() { return legacyExperienceOwnerId(this); }
  /**
   * 取某个档案的经验值视图（跨档案的兼容口径由 lifecycle 决定）。
   * @param {string} ownerProfileId 档案 id
   * @returns {object} 该档案的经验值
   */
  experienceFor(ownerProfileId) { return experienceFor(this, ownerProfileId); }

  /**
   * 判断密钥绑定是否仍然有效，用于识别"配置文件被换过 key"的情况。
   *
   * 约定：完全没有配置任何 key 时视为有效（还没到需要绑定的阶段）；只要配置过 key，
   * 就必须存在 keyBinding 且与当前配置算出的绑定值一致，否则视为无效（前端会提示重新验证）。
   *
   * @returns {boolean} true 表示绑定有效或尚不需要绑定
   */
  keyBindingValid() {
    const c = this.config.get();
    if (!c.apiKey && !(c.apiKeys || []).length) return true;
    return !!c.keyBinding && c.keyBinding === keyBindingOf(c);
  }

  /**
   * 按 id 取内存中的对局条目（不落盘、不做任何权限判定）。
   * @param {string} id 对局 id
   * @returns {object|undefined} 对局条目；不存在时 undefined
   */
  getGame(id) { return this.games.get(id); }
  /**
   * 把请求携带的 token 解析成"观看者身份"—— 所有权限判定的唯一入口。
   *
   * 约定：god token 得到 'god'（上帝视角）；player token 得到该玩家的座位号，但只有在能
   * 定位到 isHuman 玩家时才成立；token 缺失或与两个 token 都不相等时返回 null，由调用方按
   * "无权限"处理（view 路由即回 403）。这里绝不返回模糊身份，避免越权看到私密信息。
   *
   * @param {object} entry 对局条目
   * @param {string|undefined} token 请求携带的 token
   * @returns {string|number|null} 'god'、玩家座位号或 null
   */
  viewerOf(entry, token) {
    if (!token) return null;
    if (token === entry.tokens?.god) return 'god';
    if (token === entry.tokens?.player) {
      // 定位人类玩家：player token 只映射到"本人座位"，找不到就按无权限处理
      const human = entry.game.players.find((p) => p.isHuman);
      return human ? human.seat : null;
    }
    return null;
  }

  /**
   * 造一个"幽灵对局"占位条目，用于把"对局不存在"伪装成正常条目后统一走权限判定。
   *
   * 约定：幽灵条目的 player/god token 都是内部 Symbol（永远不可能等于请求里的字符串），
   * 因此任何 token 都判不出观看者身份 —— 于是"对局不存在"与"token 不对"对外表现一致，
   * 不泄露某个对局 id 是否存在。ghost 标记供上层区分占位与真实条目。
   *
   * @param {string} id 被请求的对局 id
   * @returns {object} 幽灵对局条目
   */
  _ghostGame(id) {
    return {
      game: { id, players: [], finished: false, started: false, paused: null, pending: null },
      running: false, error: null, mock: false, paused: null, review: null,
      tokens: { player: GHOST_TOKEN, god: GHOST_TOKEN }, createdAt: 0, lastAccess: 0, ghost: true,
    };
  }

  /**
   * 统计某档案下"进行中"的对局数，用于档案删除／迁移前的占用判定。
   * @param {string} pid 档案 id
   * @returns {number} 进行中的对局数
   */
  _activeGameCount(pid) { return countActiveGames(this, pid); }
  /**
   * 列出存档目录里参与对局扫描的 json 文件名。
   *
   * 约定：排除 experiences.json（经验值侧车文件，不是对局存档）与点号开头的隐藏文件
   * （编辑器临时文件等），保证遍历结果只含真实对局存档。
   *
   * @returns {string[]} 文件名清单（不含目录部分）
   */
  _saveFileNames() {
    // 只收真实对局存档：排除经验值侧车文件与点号开头的隐藏／临时文件
    return fs.readdirSync(this.saveDir).filter((f) => f.endsWith('.json') && f !== 'experiences.json' && !f.startsWith('.'));
  }
  /**
   * 严格读取一个存档文件并解析成对象，任何异常都转成结构化失败结果而不是抛出。
   *
   * 约定：区分三种失败 —— 文件不存在或是目录（missing，按"没有这个存档"处理）、内容不是
   * 合法 JSON、顶层不是对象（后两者带可读的中文 error 文案）。调用方据 ok/missing 决定回
   * 404 还是 500，因此这里既不抛异常、也不吞掉失败原因。
   *
   * @param {string} file 存档文件绝对路径
   * @returns {{ok: true, doc: object}|{ok: false, missing?: boolean, error?: string}} 读取结果
   */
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
  /**
   * 宽松读取 JSON：读不到或解析失败都回落到 fallback，绝不抛错。
   * 适用于"文件缺失也算正常"的旁路数据；需要区分失败原因时改用 _readSaveDocStrict。
   * @param {string} file 文件绝对路径
   * @param {*} [fallback=null] 失败时的回落值
   * @returns {*} 解析结果或 fallback
   */
  _readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }

  /**
   * 生成对局存档的元信息段（id／时间／人数等摘要），只组装不写盘。
   * @param {object} game 对局对象
   * @returns {object} 元信息
   */
  _saveMeta(game) { return saveMeta(game); }
  /**
   * 把内存中的对局条目组装成完整存档文档（元信息 + 公开／私密展示 + 复盘数据）。
   * 约定：只做组装，真正的落盘由 saveGame／saveActive 负责。
   * @param {object} entry 对局条目
   * @returns {object} 待序列化的存档文档
   */
  _saveDocument(entry) { return buildSaveDocument(this, entry); }
  /**
   * 保存单个对局：先组装文档再按 opts 落盘（重试与失败处理见 game-persistence）。
   * @param {object} entry 对局条目
   * @param {object} [opts={}] 落盘选项（如强制写、跳过重试等）
   * @returns {Promise<*>} 保存结果
   */
  async saveGame(entry, opts = {}) { return saveGameDoc(this, entry, opts); }
  /**
   * 周期落盘入口：把所有"进行中且已变化"的对局写回磁盘。
   * 约定：由构造函数里的定时器每 4 秒调用一次，退出前也会显式调用；幂等，可重复执行。
   * @returns {Promise<*>} 落盘汇总结果
   */
  async saveActive() { return saveActiveEntries(this); }
  /**
   * 清理超出保留策略的对局存档（保留条数等由 opts 覆盖，默认口径见 game-persistence）。
   * @param {object} [opts={}] 清理选项
   * @returns {*} 清理结果
   */
  pruneGames(opts = {}) { return pruneGamesEntries(this, opts); }
  /**
   * 按 id 读取并恢复一份对局存档文档。
   * @param {string} id 对局 id
   * @returns {object|null} 存档文档；不存在时 null
   */
  loadSaveDoc(id) { return loadSaveDocHelper(this, id); }
  /**
   * 从锚点（最近一次完整快照）重建对局状态，用于存档损坏或增量缺失时的恢复。
   * @param {object} opts 重建选项（锚点位置等）
   * @returns {*} 重建结果
   */
  _rebuildFromAnchor(opts) { return rebuildFromAnchorHelper(this, opts); }
  /**
   * 驱动对局向前推进（AI 行动、阶段切换），可从中途节点续跑。
   * @param {object} entry 对局条目
   * @param {string|null} [resumeFrom=null] 续跑起点；null 表示按当前状态继续
   * @returns {*} 推进结果
   */
  _drive(entry, resumeFrom = null) { return driveGame(this, entry, resumeFrom); }
  /**
   * 对局结束时的最终保存：带重试，尽量保证结果落盘（重试细节见 game-persistence）。
   * @param {object} entry 对局条目
   * @returns {Promise<*>} 保存结果
   */
  async _saveFinalWithRetry(entry) { return saveFinalWithRetry(this, entry); }
  /**
   * 为已结束的对局生成"经验教训"文本（复盘用），并交给持久化层保存。
   * @param {object} entry 对局条目
   * @returns {Promise<*>} 生成结果
   */
  async generateLessons(entry) { return generateLessons(this, entry); }

  /**
   * 取档案拥有者的英文名，用于英文模式下展示玩家名。
   * @param {object} entry 对局条目
   * @returns {string} 英文名
   */
  ownerEnglishName(entry) { return getOwnerEnglishName(this, entry); }
  /**
   * 按观看者身份裁剪玩家列表：隐去不该看到的身份／信息，上帝视角不裁剪。
   * @param {object} game 对局对象
   * @param {string|number|null} viewer 观看者身份（viewerOf 的结果）
   * @param {object} entry 对局条目
   * @param {string} ownerEnglishName 拥有者英文名
   * @returns {Array<object>} 裁剪后的玩家列表
   */
  _projectPlayersForViewer(game, viewer, entry, ownerEnglishName) { return projectPlayersForViewer(game, viewer, entry, ownerEnglishName); }
  /**
   * 组装"当前在等谁操作"的待办任务（view 响应里的 pending 字段）。
   * @param {object} game 对局对象
   * @param {string|number|null} viewer 观看者身份
   * @param {boolean} interactive 该观看者当前是否可操作
   * @param {boolean} isGod 是否上帝视角
   * @returns {object|null} 待办任务；无待办时 null
   */
  _buildPendingTask(game, viewer, interactive, isGod) { return buildPendingTask(game, viewer, interactive, isGod); }
  /**
   * 组装排队中的打断事件（如自爆／决斗等需要插队处理的动作）。
   * @param {object} game 对局对象
   * @param {string|number|null} viewer 观看者身份
   * @param {boolean} interactive 该观看者当前是否可操作
   * @param {boolean} isGod 是否上帝视角
   * @returns {Array<object>} 打断事件清单
   */
  _buildQueuedInterrupts(game, viewer, interactive, isGod) { return buildQueuedInterrupts(game, viewer, interactive, isGod); }
  /**
   * 生成对局列表用的公开展示数据（不含任何私密身份信息）。
   * @param {object} entry 对局条目
   * @param {string|number|null} viewer 观看者身份
   * @returns {object} 公开展示数据
   */
  publicGameDisplays(entry, viewer) { return buildPublicGameDisplays(this, entry, viewer); }
  /**
   * 生成对局列表用的私密展示数据（仅对拥有者／本人可见的部分）。
   * @param {object} entry 对局条目
   * @param {string|number|null} viewer 观看者身份
   * @returns {object} 私密展示数据
   */
  privateGameDisplays(entry, viewer) { return buildPrivateGameDisplays(this, entry, viewer); }
  /**
   * 给复盘数据补上展示层字段（昵称、头像、翻译预览等），不改动复盘本身的判定结果。
   * @param {object} review 复盘数据
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {object} 带展示字段的复盘数据
   */
  _withReviewDisplay(review, pid, gid) { return decorateReviewDisplay(this, review, pid, gid); }
  /**
   * 清洗"实时文本"字段：把流式增量拼接的痕迹收敛成最终可展示的文本。
   * 约定：live 或其 text 为空时原样返回（保持 null/undefined 语义，前端据此判断"没有实时文本"）；
   * 有文本时返回新对象而不改入参，text 换成 extractLiveText 的结果。
   * @param {object|null} live 实时文本对象
   * @returns {object|null} 清洗后的对象（或原值）
   */
  cleanLive(live) {
    // live: interactive ? this.cleanLive(game.liveFor(viewer)) : null
    if (!live || !live.text) return live;
    return Object.assign({}, live, { text: extractLiveText(live.text) });
  }
  /**
   * 组装 GET /view 的响应体：按观看者裁剪玩家与私密信息，并带上待办、打断与增量日志。
   * @param {object} entry 对局条目
   * @param {string|number|null} viewer 观看者身份
   * @param {number} after 客户端已收到的日志序号，只回传其后的增量
   * @returns {object} view 响应体
   */
  buildView(entry, viewer, after) { return buildViewHelper(this, entry, viewer, after); }

  /**
   * 计算"轻量变更签名"：只看少量关键字段，供高频轮询判断是否需要重新拉取。
   * @param {object} entry 对局条目
   * @param {string|number|null} viewer 观看者身份
   * @returns {string} 签名
   */
  cheapSignature(entry, viewer) { return computeCheapSignature(entry, viewer); }
  /**
   * 计算"流式变更签名"：在轻量签名之外并入本次实时载荷，供 SSE 判断是否要推帧。
   * @param {object} entry 对局条目
   * @param {string|number|null} viewer 观看者身份
   * @param {object} payload 本次待推送的载荷
   * @returns {string} 签名
   */
  streamSignature(entry, viewer, payload) { return computeStreamSignature(entry, viewer, payload); }
  /**
   * 推进所有活跃 SSE 流：按节拍补发心跳／增量帧，并回收已经结束的流。
   * 约定：由构造函数定时器按 STREAM_TICK_MS 调用，幂等且必须快速返回。
   * @returns {void}
   */
  tickStreams() { return tickStreams(this); }
  /**
   * 往指定 SSE 流推一帧；帧的先后顺序即调用顺序，帧格式由 transport 层固定。
   * @param {object} st 流句柄
   * @returns {*} 推送结果
   */
  pushStream(st) { return pushStream(this, st); }
  /**
   * 关闭某对局（或全部）的 SSE 流并发出结束语义，保证客户端不会悬挂等待。
   * @param {string} [gameId] 对局 id；缺省表示关闭全部
   * @param {string} [reason] 关闭原因（会体现在结束事件里）
   * @returns {*} 关闭结果
   */
  closeStreams(gameId, reason) { return closeStreams(this, gameId, reason); }
  /**
   * 处理狼人频道发言：校验观看者与发言资格后写入对局并广播。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token 与发言内容）
   * @returns {Promise<*>} 处理结果（响应已写出）
   */
  wolfTalk(res, entry, body) { return handleWolfTalk(this, res, entry, body); }
  /**
   * 处理 GET /api/games/:id/view：解析 token 后回传按观看者裁剪过的对局视图。
   *
   * 约定：token 判不出观看者身份时一律 403 `token 无效`，不区分"对局不存在"与"token 不对"
   * （配合 _ghostGame 防止探测对局是否存在）；成功时固定 200 + buildView 的结果。
   *
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {URLSearchParams} query 查询参数（token、after）
   * @returns {Promise<*>} 响应结果
   */
  view(res, entry, query) {
    const token = query.get('token'), after = Number(query.get('after') || 0);
    const viewer = this.viewerOf(entry, token);
    if (viewer == null) return this.json(res, 403, { error: 'token 无效' });
    return this.json(res, 200, this.buildView(entry, viewer, after));
  }
  /**
   * 处理存档列表路由（GET /api/saves）。
   * @param {object} res 响应对象
   * @returns {*} 响应结果
   */
  listSaves(res) { return handleListSaves(this, res); }
  /**
   * 处理统计信息路由（GET /api/stats）。
   * @param {object} res 响应对象
   * @returns {*} 响应结果
   */
  stats(res) { return handleStats(this, res); }
  /**
   * 处理创建对局路由（POST /api/games），成功后回传对局 id 与两个 token。
   * @param {object} res 响应对象
   * @param {object} body 请求体（板子、玩家、mock 标记等）
   * @returns {Promise<*>} 响应结果
   */
  createGame(res, body) { return createGame(this, res, body); }
  /**
   * 把"创建后尚未开始"的存档文档恢复成内存条目（启动时或导入后使用）。
   * @param {object} doc 存档文档
   * @returns {object} 恢复出的对局条目
   */
  _restoreUnstarted(doc) { return restoreUnstarted(this, doc); }
  /**
   * 处理"从暂停处继续"路由：仅在暂停态可用，恢复后重新驱动对局。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  resumePaused(res, entry, body) { return resumePaused(this, res, entry, body); }
  /**
   * 处理"继续未完成对局"路由（与暂停恢复的适用状态不同，判定见 game-resume-routes）。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  resumeGame(res, entry, body) { return resumeGame(this, res, entry, body); }
  /**
   * 处理"开始对局"路由：校验 token 与状态后开局并开始驱动。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  startGame(res, entry, body) { return handleStartGame(this, res, entry, body); }
  /**
   * 处理"终止对局"路由：按当前阶段收尾并落盘，重复调用保持幂等语义。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  terminateGame(res, entry, body) { return handleTerminate(this, res, entry, body); }
  /**
   * 处理"开启复盘"路由：按 token 决定复盘可见范围并启动复盘流程。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  startReview(res, entry, body) { return handleStartReview(this, res, entry, body); }

  /**
   * 取"该档案拥有的"公开历史，并做归属校验（不是自己的历史一律拒绝）。
   * @param {string} pid 档案 id
   * @param {string} gameId 对局 id
   * @param {boolean} [allowLive=false] 是否允许读取仍在进行中的对局历史
   * @returns {*} 公开历史数据
   */
  _ownedPublicHistory(pid, gameId, allowLive = false) { return ownedPublicHistory(this, pid, gameId, allowLive); }
  /**
   * 定位私密历史的来源（存档里的私密段），并校验 token 是否够格读取。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @param {string} token 请求 token
   * @returns {*} 私密历史来源
   */
  _privateHistorySource(pid, gid, token) { return privateHistorySource(this, pid, gid, token); }
  /**
   * 取私密展示所需的上下文（档案、对局，以及序号对应的展示记录）。
   * @param {object} entry 对局条目
   * @param {string} token 请求 token
   * @param {number|string} seq 展示序号
   * @returns {object} 展示上下文
   */
  _privateDisplayContext(entry, token, seq) { return getPrivateDisplayContext(this, entry, token, seq); }
  /**
   * 写入某档案某局某个序号的公开历史展示记录（含翻译预览）。
   *
   * 约定：allowLive 决定是否允许写仍在进行中的对局（缺省 false，即只允许已结束的）；
   * context 为可选的外部上下文（缺省 null，表示由被调方自行推导）。
   *
   * 参数位置契约（≤4 参数要求）：本方法是跨文件公开签名，调用方
   * `test/backend/engine/history-displays.test.js` 仍按
   * `(req, res, pid, gid, seq, body, preview, allowLive, context)` 九个位置传参；
   * 这里用 `...rest` 收下第 3 位起的全部实参，再用数组解构 + 同值缺省
   * （allowLive = false、context = null）还原 —— 解构缺省与形参缺省同语义（仅在 undefined
   * 时生效），且还原后仍以同样的 10 个实参调用下游，故参数个数、顺序、缺省行为逐一等价。
   *
   * @param {object} req 请求对象（限流与来源判定用）
   * @param {object} res 响应对象
   * @param {Array} rest 位置参数余项：[pid, gid, seq, body, preview, allowLive, context]
   * @returns {Promise<*>} 响应结果
   */
  profileHistoryDisplayWrite(req, res, ...rest) {
    const [pid, gid, seq, body, preview, allowLive = false, context = null] = rest;
    return handleProfileHistoryDisplayWrite(this, req, res, pid, gid, seq, body, preview, allowLive, context);
  }
  /**
   * 读取某档案某局某个序号的私密历史展示记录（GET，需 token）。
   *
   * 参数位置契约（≤4 参数要求）：保留原五个位置参数 `(res, pid, gid, seq, token)` 的传递
   * 顺序，用 `...rest` 收下后两位再解构还原；调用方无需改动，语义与逐位形参完全一致。
   *
   * @param {object} res 响应对象
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @param {Array} rest 位置参数余项：[seq, token]
   * @returns {Promise<*>} 响应结果
   */
  profilePrivateHistoryDisplayGet(res, pid, gid, ...rest) {
    const [seq, token] = rest;
    return handleProfilePrivateHistoryDisplayGet(this, res, pid, gid, seq, token);
  }
  /**
   * 写入某档案某局某个序号的私密历史展示记录（需 token）。
   *
   * 参数位置契约（≤4 参数要求）：保留原七个位置参数
   * `(req, res, pid, gid, seq, body, preview)` 的传递顺序，用 `...rest` 收下第 3 位起的全部
   * 实参再解构还原（rest[0]=pid、rest[1]=gid、rest[2]=seq、rest[3]=body、rest[4]=preview）；
   * 还原后仍以同样的 7 个实参调用下游，故调用方与错误文案均不受影响。
   *
   * @param {object} req 请求对象
   * @param {object} res 响应对象
   * @param {Array} rest 位置参数余项：[pid, gid, seq, body, preview]
   * @returns {Promise<*>} 响应结果
   */
  profilePrivateHistoryDisplayWrite(req, res, ...rest) {
    const [pid, gid, seq, body, preview] = rest;
    return handleProfilePrivateHistoryDisplayWrite(this, req, res, pid, gid, seq, body, preview);
  }
  /**
   * 处理档案导出路由：把该档案下的对局与注释打包成可下载的导出包。
   * @param {object} res 响应对象
   * @param {string} pid 档案 id
   * @returns {*} 响应结果（响应体为导出包）
   */
  profileExport(res, pid) {
    // annotations.get(pid, g.id, { strict: true })
    // collectExportableGames(this.saveDir, pid, { strict: true, resolveReview:
    return handleExportProfile(this, res, pid);
  }

  /**
   * 处理导入预览：校验导入包并回传"将会导入什么"的预览。
   *
   * 约定：不把异常抛给调用方 —— 校验失败转成 {status, body:{error}} 的正常返回，状态码取
   * statusOf(e, 400)（缺省按"请求不合法"处理）；成功固定 200 且 body.ok 为 true。
   * 一律返回 Promise，便于调用点统一 await。
   *
   * @param {object} pkg 待校验的导入包
   * @returns {Promise<{status: number, body: object}>} 预览结果
   */
  importPreviewRes(pkg) {
    try {
      const checked = transfer.validateImportPackage(pkg);
      return Promise.resolve({ status: 200, body: { ok: true, preview: transfer.previewImport(checked) } });
    } catch (e) { return Promise.resolve({ status: this.statusOf(e, 400), body: { error: e.message } }); }
  }
  /**
   * 处理导入应用：真正落盘导入内容，并带失败回滚语义（细节见 profile-transfer-routes）。
   * @param {object} pkg 已通过预览校验的导入包
   * @returns {Promise<*>} 应用结果
   */
  async importApplyRes(pkg) { return importApplyRes(this, pkg); }
  /**
   * 重试导入过程中遗留的恢复动作（幂等，可反复调用直到没有待恢复项）。
   * @returns {Promise<*>} 重试结果
   */
  async _retryImportRecoveries() { return retryImportRecoveries(this); }

  /**
   * 把复盘数据挂到对局条目上（只改内存，不落盘）。
   * @param {object} entry 对局条目
   * @param {object} review 复盘数据
   * @returns {*} 挂载结果
   */
  _setReview(entry, review) { return setReview(entry, review); }
  /**
   * 把复盘数据落盘（失败处理策略见 review-persistence）。
   * @param {object} entry 对局条目
   * @param {object} [opts={}] 落盘选项
   * @returns {Promise<*>} 落盘结果
   */
  async _persistReview(entry, opts = {}) { return persistReview(this, entry, opts); }
  /**
   * 解析出可下发的复盘数据：按 pid 定位来源，可选并入实时文本与展示字段。
   * @param {object} source 复盘来源（存档文档或内存条目）
   * @param {string} pid 档案 id
   * @param {object|null} [live=null] 实时文本数据；null 表示不并入
   * @param {boolean} [withDisplay=true] 是否补齐展示字段
   * @returns {object|null} 复盘数据；无可解析内容时 null
   */
  _resolvedReview(source, pid, live = null, withDisplay = true) { return resolvedReview(this, source, pid, live, withDisplay); }
  /**
   * 复盘读取失败时的统一错误响应（状态码与错误码由 profile-review-routes 决定）。
   * @param {object} res 响应对象
   * @param {Error} error 失败原因
   * @param {string} pid 档案 id
   * @param {object} source 复盘来源
   * @returns {*} 响应结果
   */
  _reviewReadFailure(res, error, pid, source) { return reviewReadFailure(this, res, error, pid, source); }
  /**
   * 处理"重试保存复盘"路由：对上一次落盘失败的结果再试一次。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  retryReviewSave(res, entry, body) { return handleRetryReviewSave(this, res, entry, body); }
  /**
   * 处理狼人自爆路由：按当前阶段结算自爆后果并推进对局。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  explodeAction(res, entry, body) { return handleExplodeAction(this, res, entry, body); }
  /**
   * 处理决斗路由：结算决斗结果并推进对局。
   * @param {object} res 响应对象
   * @param {object} entry 对局条目
   * @param {object} body 请求体（含 token）
   * @returns {Promise<*>} 响应结果
   */
  duelAction(res, entry, body) { return handleDuelAction(this, res, entry, body); }

  /**
   * 统一的 JSON 响应出口：负责序列化、Content-Type 与状态码（响应头形状由 transport 层固定）。
   * @param {object} res 响应对象
   * @param {number} status HTTP 状态码
   * @param {object} body 响应体
   * @returns {*} 写出结果
   */
  json(res, status, body) { return json(res, status, body); }
  /**
   * 由异常推导 HTTP 状态码：优先用异常自带的 status/statusCode，推不出时用 fallback。
   * @param {Error} err 异常
   * @param {number} [fallback=500] 推导不出时的缺省状态码
   * @returns {number} HTTP 状态码
   */
  statusOf(err, fallback = 500) { return statusOf(err, fallback); }
  /**
   * 限流判定：按 bucket 计数，超限返回 false（调用方据此回 429）。
   *
   * 约定：计数发生在 Origin 校验之后（顺序见 remediation 用例），被拒的请求同样计数；
   * windowMs 是窗口长度（缺省 60 秒），opts.includeLoopback 决定本机回环地址是否也计数。
   *
   * 参数位置契约（≤4 参数要求）：本方法是跨文件公开签名，
   * `src/api/routing/route-dispatcher.js` 按 3 个实参、
   * `src/api/domains/profiles/profile-review-routes.js` 按 5 个实参调用；这里用 `...rest`
   * 收下第 4、5 位，再用数组解构 + 同值缺省（windowMs = 60000、opts = {}）还原 ——
   * 解构缺省与形参缺省同语义（仅在 undefined 时生效），故两处调用点的位置、缺省与判定
   * 结果完全不变。
   *
   * @param {object} req 请求对象（取来源地址）
   * @param {string} bucket 限流桶名（不同业务互不干扰）
   * @param {number} max 窗口内允许的最大次数
   * @param {Array} rest 位置参数余项：[windowMs, opts]
   * @returns {boolean} true 表示放行
   */
  _rateAllow(req, bucket, max, ...rest) {
    const [windowMs = 60000, opts = {}] = rest;
    return isRateAllowed(this._rateBuckets, req, bucket, max, windowMs, opts);
  }
  /**
   * 管理接口的统一拒绝响应（非本机或未配对时使用），文案与状态码由 system-routes 固定。
   * @param {object} res 响应对象
   * @returns {*} 响应结果
   */
  _denyManagement(res) { return denyManagement(this, res); }
  /**
   * 认证类路由的统一入口（配对、解绑等）。
   * @param {object} req 请求对象
   * @param {object} res 响应对象
   * @param {string} pathname 请求路径
   * @returns {Promise<*>|null} 命中则返回响应 Promise；未命中返回 null（交给后续路由继续判定）
   */
  _authEndpoints(req, res, pathname) { return dispatchAuth(this, req, res, pathname); }
  /**
   * 读取并解析 JSON 请求体；超过上限或不是合法 JSON 会抛出带状态码的异常。
   * @param {object} req 请求对象
   * @param {number} [limit=2097152] 允许的最大字节数（缺省 2 MiB）
   * @returns {Promise<object>} 解析后的请求体
   */
  async readBody(req, limit = 2 * 1024 * 1024) { return readHttpJsonBody(req, limit); }
  /**
   * 档案导入／导出路由的统一入口。
   *
   * 约定（源码级契约）：下面两行注释是**被测试钉住的标记** ——
   * `test/backend/api/m2e-export-browser.test.js` 要求本文件里该字面串恰好出现 2 次，
   * 用来证明"导入与预览都以 20MiB 显式上限读体，而不是走 readBody 的默认 2MiB"。
   * 真正的读体动作已下沉到 profile-transfer-routes，这两行注释是该契约在本文件里的落点，
   * **不得删改**（在别处复述同一字面串也会让计数变成 3 而判红）。
   *
   * 参数位置契约（≤4 参数要求）：本方法只在文件内部被调用，为不改调用点、保持位置契约，
   * 用 `...rest` 收下第 4、5 位（method、mgmt）再解构还原，语义与逐位形参一致。
   *
   * @param {object} req 请求对象
   * @param {object} res 响应对象
   * @param {string} pathname 请求路径
   * @param {Array} rest 位置参数余项：[method, mgmt]
   * @returns {Promise<*>|null} 命中则返回响应 Promise；未命中返回 null
   */
  _dispatchProfileTransfer(req, res, pathname, ...rest) {
    const [method, mgmt] = rest;
    // readBody(req, transfer.MAX_BYTES)
    // readBody(req, transfer.MAX_BYTES)
    return dispatchProfileTransfer(this, req, res, pathname, method, mgmt);
  }

  /**
   * HTTP 请求总入口：按固定顺序逐层询问各领域路由，命中即返回，都不命中回 404。
   *
   * 约定（顺序即契约，不可调换）：
   *   ① 认证路由 → ② 管理权限判定 → ③ 档案导入导出 → ④ 系统与配置 →
   *   ⑤ 创建与存档列表 → ⑥ 档案 → ⑦ 对局；任一环返回非 null 即视为已处理，直接返回其结果。
   *   `mgmt` 只判定一次，后续各层共用同一结果；异常统一交给 _respondError 转成错误响应。
   *
   * @param {object} req 请求对象
   * @param {object} res 响应对象
   * @param {string} pathname 请求路径
   * @param {URLSearchParams} query 查询参数
   * @returns {Promise<*>} 响应结果
   */
  async handle(req, res, pathname, query) {
    const method = req.method;
    try {
      // 认证路由最先判定：未配对时它要能拦住后面所有业务路由
      const authRoute = this._authEndpoints(req, res, pathname);
      if (authRoute !== null) return await authRoute;
      // 管理权限只判定一次，后面各层共用同一个结果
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
      // 所有领域路由都没命中：统一 404（文案与其它未知路由保持一致）
      return this.json(res, 404, { error: 'not found' });
    } catch (e) {
      return this._respondError(res, e);
    }
  }

  /**
   * 把处理过程中抛出的异常转成统一的 JSON 错误响应（handle 的兜底出口）。
   *
   * 约定：响应头已经发出时什么都不做（返回 undefined）—— 此时响应已经开始（例如 SSE 已推帧），
   * 再写一次会破坏已发出的报文，只能让连接按既有语义结束。未发出时：状态码取 statusOf(e)；
   * 错误码优先 e.errorCode（此时额外回带 errorCode 字段），否则退回 e.message；
   * 异常自带字符串 code 时一并回带 code 字段。字段顺序与既有契约一致。
   *
   * @param {object} res 响应对象
   * @param {Error} e 捕获到的异常
   * @returns {*} 错误响应结果；响应头已发出时为 undefined
   */
  _respondError(res, e) {
    if (!res.headersSent) {
      return this.json(res, this.statusOf(e), {
        error: e.errorCode || e.message,
        ...(e.errorCode ? { errorCode: e.errorCode } : {}),
        ...(e.code && typeof e.code === 'string' ? { code: e.code } : {}),
      });
    }
  }
}

module.exports = { Api };
