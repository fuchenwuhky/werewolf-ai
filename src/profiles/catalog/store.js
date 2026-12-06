/**
 * store.js — 本机玩家档案存储（整改方案 DATA-01）
 *
 * 设计要点：
 *   · 零运行时依赖：JSON + 临时文件→原子替换；
 *   · 按资源排队写（同一文件不并发写）；
 *   · revision 乐观并发：PATCH 带 expectedRevision，过期写抛 409 语义错误；
 *   · profileId 为 UUID，路径拼接前先白名单校验，拒绝路径穿越；
 *   · 归档代替删除；物理回收在 trash/，最后一份可用档案不可归档。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { STALE_TMP_MS, tmpPathFor, cleanupStaleTmp } = require('../../platform/persistence/tmp-files');
const { normalizePrefs, DEFAULT_PREFS } = require('../../../web/shared/locale-state');
const DisplayText = require('../display/display-text');
const { AVATAR_FILE } = require('../avatar/avatar');
const {
  SCHEMA_VERSION, MAX_NICKNAME, MAX_BIO, AVATARS,
  ConflictError, ValidationError, NotFoundError,
  newId, isValidId, cpLen, cleanNickname, cleanBio, cleanAvatar, avatarUrlOf,
} = require('./store-validation');
const {
  checkProfileRevision, rollbackAvatarFile, saveCustomAvatar, clearCustomAvatar, readCustomAvatar,
} = require('../avatar/store-avatar');
const {
  trashProfile, listTrashProfiles, restoreProfileDirectory, restoreProfileFromTrash, reconcileTrashDirectory,
} = require('./store-trash');

/**
 * 玩家档案持久化存储服务
 *
 * 并发约定：所有会改动磁盘的路径都必须经 `_serialize`（全局互斥）或 `_atomicWrite`
 * （按文件排队）串行化，因此构造完成后实例可被安全地并发调用；读路径不加锁，
 * 读到的永远是最近一次原子替换后的完整文件，不会看到写了一半的内容。
 */
class ProfileStore {
  /**
   * 建立存储根目录，并立即做一次启动自愈（清理残留临时文件、回收站对账）。
   *
   * @param {object} [opts]
   * @param {string} opts.dataDir - 数据根目录
   * @param {object|null} [opts.logger] - 日志记录器
   */
  constructor({ dataDir, logger = null } = {}) {
    if (!dataDir) throw new Error('ProfileStore 需要 dataDir');
    this.root = path.join(dataDir, 'profiles');
    this.logger = logger;
    this._queues = new Map();
    this._mutex = Promise.resolve();
    fs.mkdirSync(this.root, { recursive: true });
    this._cleanupStaleTmp();
    this._reconcileTrash();
  }

  /**
   * 枚举需要清理临时文件的目录：档案根、每个档案目录，以及其中已存在的
   * annotations / history-displays 子目录。
   *
   * 为什么按磁盘现状枚举而不是复用索引：崩溃残留的目录可能已经不在 index.json 里，
   * 只有扫目录才能覆盖这些孤儿；根目录读不到时（例如刚被外部删除）静默返回已知清单，
   * 清理是尽力而为的维护动作，不该让实例构造失败。回收站目录本身不参与清理。
   *
   * @returns {string[]} 目录绝对路径清单，首项固定为档案根
   */
  _collectTmpDirs() {
    const dirs = [this.root];
    const trashName = path.basename(this.trashDir());
    try {
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === trashName) continue;
        const dir = path.join(this.root, entry.name);
        dirs.push(dir);
        const anno = path.join(dir, 'annotations');
        if (fs.existsSync(anno)) dirs.push(anno);
        const history = path.join(dir, 'history-displays');
        if (fs.existsSync(history)) dirs.push(history);
      }
    } catch (_) {}
    return dirs;
  }

  /**
   * 清理各目录中超过保留期的残留临时文件，返回实际删除条数。
   *
   * 幂等且可重复调用：只删超过 maxAgeMs 的临时文件，因此正在写入的临时文件不会被误删；
   * 单个目录的清理失败由 cleanupStaleTmp 自行吞掉，不影响其它目录，也不改变本函数的返回值语义。
   * 有删除且配置了 logger 时记一条 info 日志（文案固定，便于日志检索）。
   *
   * @param {object} [opts]
   * @param {number} [opts.maxAgeMs] - 临时文件保留时长（毫秒），超过即视为残留
   * @returns {number} 实际删除的文件数；0 表示无需清理
   */
  _cleanupStaleTmp({ maxAgeMs = STALE_TMP_MS } = {}) {
    const dirs = this._collectTmpDirs();
    const removed = [];
    for (const dir of dirs) {
      for (const name of cleanupStaleTmp(dir, { maxAgeMs })) {
        removed.push(path.relative(this.root, path.join(dir, name)));
      }
    }
    if (removed.length && this.logger) {
      this.logger.info('profiles', `清理残留临时文件 ${removed.length} 个（${removed.join('、')}）`);
    }
    return removed.length;
  }

  /** 档案索引文件（index.json）的绝对路径；索引与各档案目录同根，便于整目录搬迁。 */
  indexPath() { return path.join(this.root, 'index.json'); }

  /**
   * 档案目录的绝对路径。
   *
   * 安全约定：拼接路径前强制做 id 白名单校验，非法 id（含 `../` 之类的穿越尝试）
   * 一律拒绝，绝不用未经校验的字符串拼磁盘路径。
   *
   * @param {string} id - profileId
   * @returns {string} 档案目录绝对路径
   * @throws {ValidationError} id 不是本系统签发的合法形态
   */
  profileDir(id) {
    if (!isValidId(id)) throw new ValidationError('非法 profileId');
    return path.join(this.root, id);
  }

  /**
   * 档案主文件（profile.json）的绝对路径。
   * @param {string} id - profileId
   * @returns {string} 档案文件绝对路径
   * @throws {ValidationError} id 非法（由 profileDir 抛出）
   */
  profileFile(id) { return path.join(this.profileDir(id), 'profile.json'); }

  /** 回收站根目录的绝对路径；目录名固定为 trash，不参与档案枚举与临时文件清理。 */
  trashDir() { return path.join(this.root, 'trash'); }

  /**
   * 原子写：先写同目录临时文件，再 rename 覆盖目标，且同一目标文件上的写任务严格串行。
   *
   * 为什么必须排队：同一文件并发写时，后发起的 rename 可能早于先发起的完成，内容会倒退；
   * 前序任务失败不阻断后续任务（`catch` 吞掉拒绝，队列不因一次失败而断链）。
   * 队列在最后一个任务结束后自行清理，避免 Map 无界增长。
   *
   * @param {string} file - 目标文件绝对路径
   * @param {string} data - 完整文件内容
   * @returns {Promise<void>} 内容落盘后 resolve；写临时文件或替换失败时 reject
   */
  async _atomicWrite(file, data) {
    const prev = this._queues.get(file) || Promise.resolve();
    // 排队任务：等前序写结束（无论成败）再写临时文件并原子替换，保证落盘顺序与调用顺序一致
    const job = prev.catch(() => {}).then(async () => {
      const tmp = tmpPathFor(file);
      await fs.promises.writeFile(tmp, data, 'utf8');
      await fs.promises.rename(tmp, file);
    });
    this._queues.set(file, job);
    await job;
    if (this._queues.get(file) === job) this._queues.delete(file);
  }

  /**
   * 同步原子写：临时文件 + rename 覆盖，供构造函数等无法 await 的同步路径使用。
   *
   * 与 `_atomicWrite` 的区别：不排队、不返回 Promise，失败直接向上抛，由调用方负责处置；
   * 因此只应在确认没有并发写者时使用。
   *
   * @param {string} file - 目标文件绝对路径
   * @param {string} data - 完整文件内容
   * @returns {void}
   */
  _atomicWriteSync(file, data) {
    const tmp = tmpPathFor(file);
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, file);
  }

  /**
   * 全局互斥串行化：把 fn 排到互斥链尾部，保证同一实例上的写事务不交叉执行。
   *
   * 关键约定：无论 fn 成功还是失败，互斥链都必须继续（`prev.then(fn, fn)` 让失败也接着跑），
   * 否则一次校验失败会把之后所有写请求永久堵死。返回的 Promise 就是本次 fn 的结果。
   *
   * @param {() => Promise<any>} fn - 待串行执行的写事务
   * @returns {Promise<any>} fn 的返回值；fn 失败时同样向外 reject
   */
  _serialize(fn) {
    const prev = this._mutex;
    this._mutex = prev.then(fn, fn);
    return this._mutex;
  }

  /**
   * 读取并解析 JSON 文件；文件缺失、为空或内容损坏时一律返回 fallback。
   *
   * 为什么吞掉异常：调用方用 fallback 表达"当作不存在"，让损坏文件各自走修复路径，
   * 而不是让整个列表接口 500。因此本函数不会因为坏文件而抛错。
   *
   * @param {string} file - 文件绝对路径
   * @param {any} fallback - 读取或解析失败时的返回值
   * @returns {any} 解析结果；失败时返回 fallback
   */
  _readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }

  /**
   * 读取档案索引，并保证 `profiles` 一定是数组。
   *
   * 索引缺失或损坏时给出空索引骨架（revision 从 0 起），使首次写入自然成为 revision 1；
   * `profiles` 被外部改成非数组时原地纠正为空数组，避免后续遍历抛错。
   *
   * @returns {{schemaVersion: string, revision: number, profiles: Array<object>}} 索引对象
   */
  _readIndex() {
    const idx = this._readJson(this.indexPath(), { schemaVersion: SCHEMA_VERSION, revision: 0, profiles: [] });
    if (!Array.isArray(idx.profiles)) idx.profiles = [];
    return idx;
  }

  /**
   * 写入索引，并把 revision 递增 1（每次成功写入都是一次新版本）。
   *
   * 注意：递增发生在写盘之前且只改内存对象，写失败时磁盘上的 revision 保持不变；
   * 调用方拿到的 idx 已是递增后的版本。
   *
   * @param {object} idx - 索引对象（原地修改）
   * @returns {Promise<void>} 索引落盘后 resolve
   */
  async _writeIndex(idx) {
    idx.revision = (idx.revision || 0) + 1;
    await this._atomicWrite(this.indexPath(), JSON.stringify(idx, null, 2));
  }

  /**
   * 把档案完整对象投影成列表行（索引页展示所需的精简字段）。
   *
   * 约定：所有可选字段都补默认值（英文展示、自定义头像、偏好、时间），保证前端拿到的行结构稳定；
   * `lastUsedAt` 缺失时按"最近使用→创建时间→更新时间"逐级降级；`archivedAt` 统一归一为 null 或时间字符串。
   *
   * @param {object} prof - 档案完整对象
   * @returns {object} 列表行
   */
  _profileRow(prof) {
    return {
      id: prof.id, nickname: prof.nickname, avatarId: prof.avatarId, bio: prof.bio,
      englishName: prof.englishName || '', englishBio: prof.englishBio || null,
      customAvatar: prof.customAvatar || null,
      avatarUrl: avatarUrlOf(prof),
      preferences: prof.preferences || { fontScale: 1, layout: 'reading', reducedMotion: false },
      createdAt: prof.createdAt, updatedAt: prof.updatedAt, revision: prof.revision,
      archivedAt: prof.archivedAt || null,
      lastUsedAt: prof.lastUsedAt || prof.createdAt || prof.updatedAt,
    };
  }

  /**
   * 列出档案摘要，顺序与索引中的登记顺序一致。
   *
   * 索引里登记、但档案文件已丢失或损坏（读不出）的条目会被跳过而不是报错，
   * 这样一条坏档案不会让整个列表接口失败；`includeArchived=false` 时排除已归档档案，
   * 供"是否还剩可用档案"这类判定使用。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.includeArchived] - 是否包含已归档档案
   * @returns {Array<object>} 列表行数组（可能为空）
   */
  list({ includeArchived = true } = {}) {
    const idx = this._readIndex();
    const out = [];
    for (const p of idx.profiles) {
      const prof = this._readJson(this.profileFile(p.id), null);
      if (!prof) continue;
      if (!includeArchived && prof.archivedAt) continue;
      out.push(this._profileRow(prof));
    }
    return out;
  }

  /**
   * 读取单个档案的完整对象。
   * @param {string} id - profileId
   * @returns {object} 档案对象
   * @throws {NotFoundError} 档案不存在，或文件损坏到无法解析
   */
  get(id) {
    const prof = this._readJson(this.profileFile(id), null);
    if (!prof) throw new NotFoundError(`档案不存在：${id}`);
    return prof;
  }

  /**
   * 创建档案（写事务入口）。
   *
   * 整段建档逻辑走全局互斥：并发创建时若各读旧索引再各自写回，会互相覆盖对方的 profiles 行。
   *
   * @param {object} [opts] - 建档参数（见 `_createInner`）
   * @returns {Promise<object>} 新建的档案对象
   */
  async create(opts = {}) {
    // 交给 _serialize 排队：读索引→写档案→写索引必须是一个不可被其它写事务穿插的整体
    return this._serialize(() => this._createInner(opts));
  }

  /**
   * 建档主体（调用时已在互斥内，不再自行加锁）。
   *
   * 顺序约定：先规范化用户输入并补齐默认偏好，再落盘档案文件，最后把索引行追加并写回。
   * 档案文件写入失败会直接抛出，此时索引尚未改动，因此不会留下"索引有、档案无"的悬空行；
   * 反之索引写失败时档案已存在，列表仍能通过跳过缺失文件保持可用。
   *
   * @param {object} [opts] - 建档参数
   * @param {string} opts.nickname - 昵称（按 MAX_NICKNAME 与字符白名单清洗）
   * @param {string} opts.avatarId - 头像标识（非内置头像回落默认值）
   * @param {string} [opts.bio] - 中文简介（按 MAX_BIO 清洗）
   * @param {object} [opts.preferences] - 界面偏好，与默认值逐字段合并
   * @param {*} [opts.englishName] - 英文名展示字段；undefined 表示不设置
   * @param {*} [opts.englishBio] - 英文简介；字符串走生成，其它值按既有结构规范化
   * @param {string} [opts.englishBioSource] - 英文简介的中文来源文本（必须是字符串）
   * @returns {Promise<object>} 新建的档案对象，revision 从 1 起
   * @throws {ValidationError} 输入清洗或 englishBioSource 校验不通过
   */
  async _createInner({ nickname, avatarId, bio = '', preferences, englishName, englishBio, englishBioSource } = {}) {
    const now = new Date().toISOString();
    const prof = {
      schemaVersion: SCHEMA_VERSION,
      id: newId(),
      nickname: cleanNickname(nickname),
      avatarId: cleanAvatar(avatarId),
      bio: cleanBio(bio),
      preferences: { ...DEFAULT_PREFS },
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
      archivedAt: null,
      revision: 1,
    };
    this._applyCreateEnglishFields(prof, { englishName, englishBio, englishBioSource });
    if (preferences && typeof preferences === 'object' && !Array.isArray(preferences)) {
      prof.preferences = normalizePrefs(preferences, prof.preferences);
    }
    const idx = this._readIndex();
    idx.profiles.push({ id: prof.id, nickname: prof.nickname, avatarId: prof.avatarId, archivedAt: null, updatedAt: prof.updatedAt });
    fs.mkdirSync(this.profileDir(prof.id), { recursive: true });
    await this._atomicWrite(this.profileFile(prof.id), JSON.stringify(prof, null, 2));
    await this._writeIndex(idx);
    return prof;
  }

  /**
   * 按建档入参写入英文展示字段（englishName / englishBio），只写显式出现的键。
   *
   * 失败语义：englishBioSource 传了非字符串时立刻抛 ValidationError，且该检查**先于** englishBio 赋值，
   * 因此不会产生"名字写了、简介没写"的半成品（构造中的对象本身也不会落盘）。
   * englishBioSource 缺省时用已清洗的中文简介 prof.bio 作为生成来源。
   *
   * @param {object} prof - 正在构造的档案对象（原地修改）
   * @param {object} fields - 英文展示入参
   * @param {*} fields.englishName - 英文名；undefined 表示不改写该字段
   * @param {*} fields.englishBio - 英文简介；字符串按来源文本生成，其它值按既有结构规范化
   * @param {string} [fields.englishBioSource] - 中文来源文本（若存在则必须是字符串）
   * @returns {void}
   * @throws {ValidationError} englishBioSource 存在但不是字符串
   */
  _applyCreateEnglishFields(prof, { englishName, englishBio, englishBioSource }) {
    if (englishName !== undefined) prof.englishName = DisplayText.englishName(englishName);
    if (englishBioSource !== undefined && typeof englishBioSource !== 'string') throw new ValidationError('Invalid englishBioSource');
    if (englishBio !== undefined) {
      prof.englishBio = typeof englishBio === 'string'
        ? DisplayText.makeEnglishBio(englishBio, englishBioSource === undefined ? prof.bio : cleanBio(englishBioSource))
        : DisplayText.normalizeEnglishBio(englishBio);
    }
  }

  /**
   * 更新档案（写事务入口）。
   *
   * 与 create 同样走全局互斥：读→校验→改→写必须整体串行，
   * 否则两个并发 PATCH 会在同一 revision 上互相覆盖。
   *
   * @param {string} id - profileId
   * @param {object} [patch] - 待更新字段与并发控制字段
   * @returns {Promise<object>} 更新后的档案对象
   */
  async update(id, patch = {}) {
    // 交给 _serialize 排队：乐观并发校验与写回必须原子成组，不能被其它写事务穿插
    return this._serialize(() => this._updateInner(id, patch));
  }

  /**
   * 更新主体（调用时已在互斥内，不再自行加锁）。
   *
   * 执行顺序即语义：先做可编辑性与乐观并发校验（不通过则档案一个字段都不改），
   * 再套用字段补丁，然后按同一个 `now` 改写归档标记与时间戳，最后落盘档案并把索引行同步过去。
   *
   * @param {string} id - profileId
   * @param {object} [patch] - 待更新字段
   * @returns {Promise<object>} 更新后的档案对象（revision 已 +1）
   * @throws {ValidationError|ConflictError|NotFoundError} 见 `_assertEditable` 与 `get`
   */
  async _updateInner(id, patch = {}) {
    const prof = this.get(id);
    this._assertEditable(prof, patch);
    this._applyTextPatches(prof, patch);
    const now = new Date().toISOString();
    this._applyArchiveFlags(prof, id, patch, now);
    prof.revision += 1;
    prof.updatedAt = now;
    await this._atomicWrite(this.profileFile(id), JSON.stringify(prof, null, 2));
    await this._syncIndexRow(id, prof, now);
    return prof;
  }

  /**
   * 校验档案当前是否允许编辑；必须在任何字段被改动之前调用。
   *
   * 两条独立规则：
   *   · 已归档档案只能通过 restore 补丁编辑，否则抛 ValidationError；
   *   · 传了数字型 expectedRevision 且与当前 revision 不符时抛 ConflictError（乐观并发 409 语义）；
   *     expectedRevision 缺省或非数字时视为"不做并发校验"，允许覆盖。
   *
   * @param {object} prof - 当前档案对象
   * @param {object} patch - 请求补丁
   * @returns {void}
   * @throws {ValidationError|ConflictError} 不允许编辑时抛出
   */
  _assertEditable(prof, patch) {
    if (prof.archivedAt && !patch.restore) throw new ValidationError('已归档档案需先恢复才能编辑');
    if (typeof patch.expectedRevision === 'number' && patch.expectedRevision !== prof.revision) {
      throw new ConflictError(`另一窗口已更新该档案（当前 revision ${prof.revision}）`);
    }
  }

  /**
   * 套用文本类字段补丁（昵称／头像／简介／英文名／英文简介／界面偏好）。
   *
   * 约定：只有显式出现的键才改写（undefined 视为"本次不改"），写入前一律经过对应清洗函数；
   * 偏好只在是普通对象时合并，非法值静默忽略而不抛错（与建档路径保持一致）。
   *
   * @param {object} prof - 当前档案对象（原地修改）
   * @param {object} patch - 请求补丁
   * @returns {void}
   * @throws {ValidationError} 英文简介来源校验不通过（见 `_applyEnglishBioPatch`）
   */
  _applyTextPatches(prof, patch) {
    if (patch.nickname !== undefined) prof.nickname = cleanNickname(patch.nickname);
    if (patch.avatarId !== undefined) prof.avatarId = cleanAvatar(patch.avatarId);
    if (patch.bio !== undefined) prof.bio = cleanBio(patch.bio);
    if (patch.englishName !== undefined) prof.englishName = DisplayText.englishName(patch.englishName);
    this._applyEnglishBioPatch(prof, patch);
    if (patch.preferences && typeof patch.preferences === 'object' && !Array.isArray(patch.preferences)) {
      prof.preferences = normalizePrefs(patch.preferences, prof.preferences);
    }
  }

  /**
   * 套用英文简介补丁；`englishBio` 未出现时整体跳过，既有英文简介保持不变。
   *
   * englishBioSource 传了非字符串时抛 ValidationError，且该检查先于赋值，
   * 保证不会写入半成品；生成来源缺省时用当前中文简介 prof.bio，
   * 并把档案里原有的英文简介作为生成上下文传入。
   *
   * @param {object} prof - 当前档案对象（原地修改）
   * @param {object} patch - 请求补丁
   * @returns {void}
   * @throws {ValidationError} englishBioSource 存在但不是字符串
   */
  _applyEnglishBioPatch(prof, patch) {
    if (patch.englishBio !== undefined) {
      if (patch.englishBioSource !== undefined && typeof patch.englishBioSource !== 'string') throw new ValidationError('Invalid englishBioSource');
      prof.englishBio = DisplayText.makeEnglishBio(patch.englishBio,
        patch.englishBioSource === undefined ? prof.bio : cleanBio(patch.englishBioSource), prof.englishBio);
    }
  }

  /**
   * 套用归档／恢复补丁；两者可同时出现在一个请求里，restore 后写，故最终以"未归档"为准。
   *
   * 归档前必须确认还有别的可用档案：把自己排除后可用档案数为 0 时抛 ValidationError，
   * 保证系统里永远至少留一份可用档案。`archivedAt` 统一取调用方传入的 now，
   * 与本次 updatedAt 是同一个时间戳。
   *
   * @param {object} prof - 当前档案对象（原地修改）
   * @param {string} id - 当前档案 id（用于把自己从可用档案统计里排除）
   * @param {object} patch - 请求补丁
   * @param {string} now - 本次更新的统一时间戳（ISO 字符串）
   * @returns {void}
   * @throws {ValidationError} 试图归档最后一份可用档案
   */
  _applyArchiveFlags(prof, id, patch, now) {
    if (patch.archive) {
      // 排除自己后统计仍可用的档案数：最后一份可用档案不允许归档
      const usable = this.list({ includeArchived: false }).filter((p) => p.id !== id).length;
      if (!usable) throw new ValidationError('最后一份可用档案不可归档');
      prof.archivedAt = now;
    }
    if (patch.restore) prof.archivedAt = null;
  }

  /**
   * 把档案的最新摘要同步回索引对应行，并写回索引。
   *
   * 索引行按 id 定位：找不到就只写索引、不做同步（档案可能已被并发移出索引），
   * 不抛错也不新建行，避免把已删除的档案又"复活"成索引行。
   *
   * @param {string} id - profileId
   * @param {object} prof - 已落盘的档案对象
   * @param {string} now - 本次更新的统一时间戳（ISO 字符串）
   * @returns {Promise<void>} 索引写回后 resolve
   */
  async _syncIndexRow(id, prof, now) {
    const idx = this._readIndex();
    // 按 id 定位索引行：找不到就跳过同步，不改动索引内容
    const row = idx.profiles.find((p) => p.id === id);
    if (row) {
      row.nickname = prof.nickname;
      row.avatarId = prof.avatarId;
      row.archivedAt = prof.archivedAt || null;
      row.updatedAt = now;
    }
    await this._writeIndex(idx);
  }

  /**
   * 自定义头像文件的绝对路径（目录已由 profileDir 做 id 白名单校验）。
   * @param {string} id - profileId
   * @returns {string} 头像文件绝对路径
   */
  avatarFile(id) { return path.join(this.profileDir(id), AVATAR_FILE); }

  /**
   * 设置自定义头像（写事务入口）。
   *
   * 走全局互斥：头像文件替换与档案里的头像字段更新必须成组，避免并发设置后
   * 字段指向已被覆盖的旧文件。具体写入与失败回滚由 store-avatar 负责，本层不改其语义。
   *
   * @param {string} id - profileId
   * @param {Buffer|Uint8Array} buffer - 图片字节
   * @param {object} [opts] - 附加选项（如 mime、来源标记）
   * @returns {Promise<object>} store-avatar 的处理结果
   */
  async setAvatar(id, buffer, opts = {}) { return this._serialize(() => saveCustomAvatar(this, id, buffer, opts)); }

  /**
   * 清除自定义头像（写事务入口），回落到内置头像。
   *
   * 与 setAvatar 同样串行执行；对本来就没有自定义头像的档案是幂等的（不抛错、不产生副作用）。
   *
   * @param {string} id - profileId
   * @param {object} [opts] - 附加选项
   * @returns {Promise<object>} store-avatar 的处理结果
   */
  async clearAvatar(id, opts = {}) { return this._serialize(() => clearCustomAvatar(this, id, opts)); }

  /**
   * 读取自定义头像字节（只读，不加锁）。
   *
   * 读到的是最近一次原子替换后的完整文件；没有自定义头像时按 store-avatar 的既有约定
   * 返回空值而不是抛错，调用方据此回落到内置头像。
   *
   * @param {string} id - profileId
   * @param {object} [opts] - 附加选项
   * @returns {*} store-avatar 的读取结果
   */
  readAvatar(id, opts = {}) { return readCustomAvatar(this, id, opts); }

  /**
   * 校验档案 revision 是否符合调用方预期（乐观并发前置检查）。
   * @param {object} prof - 档案对象
   * @param {number|undefined} expectedRevision - 期望 revision；undefined 表示不校验
   * @returns {void}
   * @throws {ConflictError} revision 不匹配
   */
  _checkRevision(prof, expectedRevision) { checkProfileRevision(prof, expectedRevision); }

  /**
   * 回滚头像文件到替换前的字节，供 store-avatar 在后续步骤失败时调用。
   *
   * oldBytes 为 null／undefined 时按"原先没有头像"处理（删除已写入的文件）。
   *
   * @param {string} file - 头像文件绝对路径
   * @param {Buffer|Uint8Array|null} oldBytes - 替换前的字节
   * @returns {Promise<void>} 回滚完成后 resolve
   */
  async _rollbackAvatarFile(file, oldBytes) { return rollbackAvatarFile(this, file, oldBytes); }

  /**
   * 把已归档档案移入回收站（写事务入口）。
   *
   * 串行执行；只有已归档且没有进行中对局的档案才能删除，
   * 具体校验、墓碑写入与失败回滚在 store-trash 中完成，本层不改其语义。
   *
   * @param {string} id - profileId
   * @param {object} [opts] - 附加选项（如 activeGames）
   * @returns {Promise<{archiveId: string, dest: string}>} 回收记录
   */
  async trash(id, opts = {}) { return this._serialize(() => trashProfile(this, id, opts)); }

  /**
   * 列出回收站中的档案条目（只读）。
   * @returns {Array<object>} 回收站条目数组（可能为空）
   */
  listTrash() { return listTrashProfiles(this); }

  /**
   * 从回收站恢复指定归档。
   *
   * 恢复流程保证不覆盖已有数据：目标位置已被占用时按 store-trash 的既有策略处理。
   *
   * @param {string} archiveId - 回收站条目 id
   * @returns {object} 恢复结果
   */
  restoreFromTrash(archiveId) { return restoreProfileFromTrash(this, archiveId); }

  /**
   * 把回收站里的档案目录搬回档案根，供 store-trash 的恢复流程内部调用。
   * @param {string} id - profileId
   * @param {string} srcDir - 回收站内的源目录
   * @param {string} archiveId - 回收站条目 id
   * @returns {object} 恢复结果
   */
  _restoreDir(id, srcDir, archiveId) { return restoreProfileDirectory(this, id, srcDir, archiveId); }

  /**
   * 启动自愈：对账回收站与档案目录，修复异常中断留下的中间状态。
   *
   * 幂等，可在构造时安全重复调用；发现异常时的具体处置由 store-trash 决定。
   *
   * @returns {void}
   */
  _reconcileTrash() { reconcileTrashDirectory(this); }

  /**
   * 更新档案的最近使用时间（写事务入口）。
   *
   * 串行执行以避免与其它写路径交叉；对已归档档案是空操作（不写盘，直接返回原对象）。
   *
   * @param {string} id - profileId
   * @returns {Promise<object>} 档案对象（未改动时即读到的原对象）
   */
  async touch(id) { return this._serialize(() => this._touchInner(id)); }

  /**
   * 最近使用时间更新主体（调用时已在互斥内）。
   *
   * 已归档档案直接原样返回：不修改 lastUsedAt 也不落盘，因为归档在语义上表示"不再被使用"。
   * 返回的是同一个档案对象引用，调用方可直接读取新的时间戳。
   *
   * @param {string} id - profileId
   * @returns {Promise<object>} 档案对象
   * @throws {NotFoundError} 档案不存在
   */
  async _touchInner(id) {
    const prof = this.get(id);
    if (prof.archivedAt) return prof;
    prof.lastUsedAt = new Date().toISOString();
    await this._atomicWrite(this.profileFile(id), JSON.stringify(prof, null, 2));
    return prof;
  }
}

module.exports = {
  ProfileStore, ValidationError, ConflictError, NotFoundError, AVATARS, MAX_NICKNAME, MAX_BIO, cpLen, SCHEMA_VERSION,
  newId, isValidId, avatarUrlOf,
};
