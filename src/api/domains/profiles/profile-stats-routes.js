/**
 * @file profile-stats-routes.js - 档案历史战绩统计与对局列表分页查询
 * @description 处理 GET /api/profiles/:id/stats 与 GET /api/profiles/:id/games 端点，合并内存与磁盘状态。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROLES } = require('../../../engine/rules/roles');
const { bucketOf, isTerminated } = require('../../../../web/shared/stats-bucket');
const { normalizeLocale } = require('../../../../web/shared/locale-state');
const { GAMES_PAGE_DEFAULT, GAMES_PAGE_MAX } = require('../../constants');

/**
 * 解析字符串形态的时间值
 *
 * 约定：全数字串按**毫秒时间戳**解释（仅当能安全表示时才接受，避免超出安全整数的串被静默取整）；
 * 其余形态交给 `Date.parse`；两条路都解析不出时回落 `fallbackMs`，绝不返回 NaN 参与比较。
 *
 * @param {string} s 已 trim 的非空字符串
 * @param {number} fallbackMs 解析失败时的兜底时间戳
 * @returns {number} 毫秒时间戳
 */
function parseTimeString(s, fallbackMs) {
  // 纯数字串优先按毫秒时间戳解释（存档里的 savedAt 可能是数字的字符串形态）
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : fallbackMs;
}

/**
 * 将任意格式的时间解析为可比较的毫秒数值
 *
 * 约定：只服务于"新旧比较"，不做格式归一；数字取有限值原样、Date 取 getTime、
 * 字符串走 `parseTimeString`，其余（null/undefined/非法对象）一律回落 `fallbackMs`。
 *
 * @param {any} raw 原始时间数据（数字、字符串或 Date）
 * @param {number} [fallbackMs=0] 解析失败时的兜底时间戳
 * @returns {number} 毫秒时间戳
 */
function parseTimeValue(raw, fallbackMs = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : fallbackMs;
  }
  if (typeof raw === 'string' && raw.trim()) return parseTimeString(raw.trim(), fallbackMs);
  return fallbackMs;
}

/**
 * 解析并校验非负整数分页参数
 *
 * @param {URLSearchParams|null} query URL 查询参数
 * @param {string} name 参数名称
 * @param {number} def 默认值
 * @param {number} [max] 最大允许值
 * @returns {{ value: number }|{ error: string }} 解析结果
 */
function parsePagingInt(query, name, def, max) {
  const raw = query ? query.get(name) : null;
  if (raw === null || raw === '') return { value: def };
  if (!/^\d+$/.test(raw)) return { error: `${name} 必须是非负整数（收到 ${JSON.stringify(raw)}）` };
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return { error: `${name} 超出可表示范围（收到 ${JSON.stringify(raw)}）` };
  return { value: max === undefined ? n : Math.min(n, max) };
}

/**
 * 校验并提取对局列表筛选查询参数
 *
 * @param {URLSearchParams|null} query URL 查询参数
 * @returns {{ status: string, offset: number, limit: number }|{ error: string }} 校验结果
 */
function parseGamesListQuery(query) {
  const rawStatus = query ? query.get('status') : null;
  const status = rawStatus === null || rawStatus === '' ? 'all' : rawStatus;
  if (!['all', 'unfinished', 'finished'].includes(status)) {
    return { error: `status 只支持 all / unfinished / finished（收到 ${JSON.stringify(rawStatus)}）` };
  }
  const offset = parsePagingInt(query, 'offset', 0);
  if (offset.error) return { error: offset.error };
  const limit = parsePagingInt(query, 'limit', GAMES_PAGE_DEFAULT, GAMES_PAGE_MAX);
  if (limit.error) return { error: limit.error };
  return { status, offset: offset.value, limit: limit.value };
}

/**
 * 取存档文档里的对局对象
 *
 * 约定：`game` 缺失、是数组或不是对象时一律按**空对象**处理，让后续字段访问安全回落，
 * 而不是让整个列表/统计失败（坏形状存档按"无对局字段"参与，与旧口径一致）。
 *
 * @param {object} doc 存档文档
 * @returns {object} 对局对象（可能为空对象）
 */
function gameObjectOf(doc) {
  return doc.game && typeof doc.game === 'object' && !Array.isArray(doc.game) ? doc.game : {};
}

/**
 * 计算对局行的索引键
 *
 * 约定：有非空 id 时用 id 的字符串形态（内存条目与磁盘存档据此合并成同一行）；
 * 没有 id 时用文件名占位，前缀 `\u0000` 保证占位键永不与真实 id 撞键，使无 id 存档仍各自成行。
 *
 * @param {any} id 对局 id
 * @param {string} fileName 存档文件名
 * @returns {string} 索引键
 */
function gameRowKey(id, fileName) {
  if (id === undefined || id === null || id === '') return `\u0000file:${fileName}`;
  return String(id);
}

/**
 * 读取存档文件的修改时间
 *
 * 约定：stat 失败（文件被并发删除、无权限）**不抛错**，返回 `have: false`，
 * 由调用方决定回落值 —— 一份读不到的元数据不该让整个对局列表 500。
 *
 * @param {string} full 存档文件绝对路径
 * @returns {{ ms: number, have: boolean }} 修改时间毫秒值与是否取到
 */
function readMtimeMs(full) {
  try {
    return { ms: fs.statSync(full).mtimeMs, have: true };
  } catch (_) {
    // stat 失败：按"没有 mtime"处理（ms=0，have=false），由调用方决定是否回落
    return { ms: 0, have: false };
  }
}

/**
 * 计算行内 savedAt 展示值
 *
 * 约定：文档显式 savedAt（非 null）优先；否则用文件 mtime 的 ISO 字符串；
 * 两者都没有时为 null —— 不伪造时间，也不把 0 当成 1970 年。
 *
 * @param {any} rawSaved 文档里的 savedAt（调用方已归一成 null 或原值）
 * @param {{ ms: number, have: boolean }} mtime 文件修改时间
 * @returns {string|null} ISO 时间字符串或 null
 */
function savedAtOf(rawSaved, mtime) {
  if (rawSaved !== null) return rawSaved;
  return mtime.have ? new Date(mtime.ms).toISOString() : null;
}

/**
 * 计算对局的终止原因
 *
 * 约定：显式 terminationReason 优先；否则"已判定终止"的对局回落为 `legacy`
 * （历史存档没有该字段，用 legacy 标明是推断值）；未终止对局为 null。
 *
 * @param {object} gm 对局对象
 * @param {boolean} terminated 是否已终止
 * @returns {string|null} 终止原因
 */
function terminationReasonOf(gm, terminated) {
  return gm.terminationReason || (terminated ? 'legacy' : null);
}

/**
 * 生成归属者英文名的附加字段
 *
 * 约定：解析不出英文名时返回**空对象**（而不是 `{ ownerEnglishName: undefined }`），
 * 这样展开后不会在响应行里凭空多出一个键，保持既有响应形状与字段顺序不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} source 存档文档或内存对局条目
 * @returns {object} 含 ownerEnglishName 的对象，或空对象
 */
function englishNameField(api, source) {
  const name = api.ownerEnglishName(source);
  return name ? { ownerEnglishName: name } : {};
}

/**
 * 构建单份磁盘存档对应的对局索引条目
 *
 * 约定：`row` 的键顺序即 /games 响应行的字段顺序（id、day、phase、finished、winner、mock、
 * contentLocale、terminated、terminationReason、started、inMemory、resumable、ownerProfileId、
 * ownerNickname、[ownerEnglishName]、savedAt），不得调整；`t` 是排序时间键，
 * `anchor` 留给内存合并判断"可恢复"。磁盘行一律保留原始 id（可能是 undefined）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} prof 档案对象（昵称回落用）
 * @param {{ name: string, full: string }} file 存档文件名与绝对路径
 * @param {object} doc 已通过严格校验的存档文档
 * @returns {{ row: object, t: number, key: string, anchor: boolean }} 索引条目
 */
function buildDiskGameEntry(api, prof, file, doc) {
  const gm = gameObjectOf(doc);
  const id = gm.id;
  const mtime = readMtimeMs(file.full);
  const rawSaved = doc.savedAt || null;
  const terminated = isTerminated(gm);
  const row = {
    id,
    day: gm.day,
    phase: gm.phase,
    finished: !!gm.finished,
    winner: gm.winner || null,
    mock: !!doc.mock,
    contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
    terminated,
    terminationReason: terminationReasonOf(gm, terminated),
    started: !!gm.started,
    inMemory: api.games.has(id),
    resumable: !gm.finished && (!gm.started || !!doc.anchor),
    ownerProfileId: doc.ownerProfileId,
    ownerNickname: doc.ownerNicknameSnapshot || prof.nickname,
    ...englishNameField(api, doc),
    savedAt: savedAtOf(rawSaved, mtime),
  };
  return { row, t: parseTimeValue(rawSaved, mtime.have ? mtime.ms : 0), key: gameRowKey(id, file.name), anchor: !!doc.anchor };
}

/**
 * 扫描存档目录，构建磁盘来源的对局索引
 *
 * 约定：只收 `ownerProfileId` 等于目标档案的存档；读不出的存档里"文件缺失"静默跳过
 * （正常并发竞态），"内容损坏"记入 `corrupt` 交由调用方统一拒绝，避免返回可能少算的列表。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} prof 档案对象
 * @returns {{ byId: Map<string, object>, corrupt: string[] }} 索引与损坏记录
 */
function collectDiskGameEntries(api, pid, prof) {
  const byId = new Map();
  const corrupt = [];
  for (const f of api._saveFileNames()) {
    const full = path.join(api.saveDir, f);
    const read = api._readSaveDocStrict(full);
    if (!read.ok) {
      // 文件不存在属正常竞态；内容损坏必须留证，不能静默少算一局
      if (!read.missing) corrupt.push(read.error);
      continue;
    }
    const doc = read.doc;
    if (doc.ownerProfileId !== pid) continue;
    const entry = buildDiskGameEntry(api, prof, { name: f, full }, doc);
    byId.set(entry.key, entry);
  }
  return { byId, corrupt };
}

/**
 * 判断内存行的"可恢复"标记
 *
 * 约定：已结束对局一律不可恢复；未结束对局在"磁盘行带 anchor"或"从未开始但磁盘有该行"时为真。
 * 只有内存、没有磁盘底稿的新对局不可恢复。
 *
 * @param {object} gm 内存对局对象
 * @param {object|undefined} base 同 id 的磁盘索引条目
 * @returns {boolean} 是否可恢复
 */
function isResumableInMemory(gm, base) {
  return !gm.finished && (!!(base && base.anchor) || (!gm.started && !!base));
}

/**
 * 计算内存行的归属者昵称
 *
 * 约定：磁盘行已有的昵称快照优先（先落地者为准，内存改写昵称不改历史行），
 * 其次内存条目快照，最后回落档案当前昵称。
 *
 * @param {object|undefined} base 同 id 的磁盘索引条目
 * @param {object} entry 内存对局条目
 * @param {object} prof 档案对象
 * @returns {string} 昵称
 */
function memoryOwnerNickname(base, entry, prof) {
  if (base && base.row.ownerNickname) return base.row.ownerNickname;
  return entry.ownerNicknameSnapshot || prof.nickname;
}

/**
 * 构建内存来源的对局行
 *
 * 约定：以磁盘行（若有）为底再覆盖内存字段，因此键顺序仍是磁盘行的顺序；内存独有的行
 * 按 /games 行的标准字段顺序新建。内存状态视为最新（`inMemory` 恒为 true），
 * 但 `savedAt` 沿用磁盘行的时间（内存行没有落盘时间）。
 *
 * @param {{ api: object, pid: string, prof: object }} ctx 合并上下文
 * @param {object|undefined} base 同 id 的磁盘索引条目
 * @param {number} t 排序时间键
 * @param {{ gid: string, entry: object }} item 内存对局 id 与条目
 * @returns {object} 公开对局摘要行
 */
function buildMemoryGameRow(ctx, base, t, item) {
  const entry = item.entry;
  const gm = entry.game;
  const terminated = isTerminated(gm);
  return Object.assign({}, base ? base.row : {}, {
    id: item.gid,
    day: gm.day,
    phase: gm.phase,
    contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
    finished: !!gm.finished,
    winner: gm.winner || null,
    terminated,
    terminationReason: terminationReasonOf(gm, terminated),
    mock: !!entry.mock,
    started: !!gm.started,
    inMemory: true,
    resumable: isResumableInMemory(gm, base),
    ownerProfileId: ctx.pid,
    ownerNickname: memoryOwnerNickname(base, entry, ctx.prof),
    ...englishNameField(ctx.api, entry),
    savedAt: base ? base.row.savedAt : new Date(t).toISOString(),
  });
}

/**
 * 把内存中对局合并进磁盘索引（原地更新）
 *
 * 约定：只合并归属该档案且带 game 的内存条目；同 id 时内存覆盖磁盘，但排序时间 `t`
 * 沿用磁盘行（内存行没有更可信的时间），仅内存行才用 lastAccess/createdAt 解析出的时间。
 * 合并后的条目不带 `anchor` —— 与原有行为一致（内存状态不再依赖磁盘锚点）。
 *
 * @param {{ api: object, pid: string, prof: object }} ctx 合并上下文
 * @param {Map<string, object>} byId 磁盘索引
 * @returns {void}
 */
function mergeMemoryGameEntries(ctx, byId) {
  for (const [gid, entry] of ctx.api.games) {
    if (!entry || !entry.game || entry.ownerProfileId !== ctx.pid) continue;
    const base = byId.get(String(gid));
    const t = base ? base.t : parseTimeValue(entry.lastAccess || entry.createdAt || 0, 0);
    byId.set(String(gid), { row: buildMemoryGameRow(ctx, base, t, { gid, entry }), t, key: String(gid) });
  }
}

/**
 * 断言存档目录没有损坏数据
 *
 * 约定：存在损坏存档时**整体拒绝**（抛 code=500），而不是返回可能少算对局的部分列表 ——
 * 宁可让调用方看到明确失败，也不给一份静默不完整的战绩。详情最多列举 3 条，
 * 其余只报总数，避免响应体随损坏文件数膨胀。
 *
 * @param {string[]} corrupt 损坏记录
 * @returns {void}
 * @throws {Error} code=500，消息含损坏份数与样例
 */
function assertNoCorruptSaves(corrupt) {
  if (!corrupt.length) return;
  const detail = corrupt.slice(0, 3).join('；') + (corrupt.length > 3 ? `；…另有 ${corrupt.length - 3} 份损坏存档` : '');
  throw Object.assign(new Error(`存档目录存在损坏数据（${corrupt.length} 份），已拒绝返回可能不完整的对局列表：${detail}`), { code: 500 });
}

/**
 * 把索引输出成按时间倒序排列的公开对局行
 *
 * 约定：排序键为"时间降序，同一时间按索引键**降序**字典序"，保证同秒多局时的顺序稳定可复现
 * （分页依赖它）；输出只暴露公开行字段，内部排序键 t/key/anchor 不进入响应。
 *
 * @param {Map<string, object>} byId 索引
 * @returns {object[]} 公开对局摘要列表
 */
function toSortedRows(byId) {
  // 排序：先按时间倒序；时间相同再按 key 降序字典序，避免同秒多局顺序抖动
  return [...byId.values()].sort((a, b) => b.t - a.t || b.key.localeCompare(a.key))
    // 输出裁剪：只回公开行，内部 t/key/anchor 不进响应
    .map((x) => x.row);
}

/**
 * 收集并合并特定档案的对局列表行（内存优先覆盖磁盘状态）
 *
 * 约定：以存档目录为底、内存对局为覆盖层，两者按对局 id 合并，内存值视为最新；
 * 结果按"时间倒序 + 索引键降序"稳定排序；存在损坏存档时整体抛 500 而不是返回残缺列表。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} prof 档案对象
 * @returns {object[]} 按时间倒序排列的公开对局摘要列表
 */
function collectProfileGameRows(api, pid, prof) {
  const { byId, corrupt } = collectDiskGameEntries(api, pid, prof);
  mergeMemoryGameEntries({ api, pid, prof }, byId);
  assertNoCorruptSaves(corrupt);
  return toSortedRows(byId);
}

/**
 * 判定人类玩家的阵营判定角色
 *
 * 约定：非暗恋者一律按自身角色判定。暗恋者在 `crush` 表里存在自己座位时**按暗恋对象的角色**判定
 * （规则口径：暗恋者随对象阵营）：该座位查不到玩家、或该玩家没有角色时返回 null，此时**不再**回落
 * 到暗恋者自身角色，该局按"阵营不可判定"处理；只有 crush 表里没有自己座位（未指定/旧存档）时，
 * 才回落到暗恋者自身角色。
 *
 * @param {object} gm 对局对象
 * @param {object} human 人类玩家行
 * @returns {string|null} 用于查角色表的角色标识
 */
function resolveJudgedRole(gm, human) {
  const crushSeat = human.role === 'admirer' && gm.crush ? gm.crush[human.seat] : null;
  if (!crushSeat) return human.role;
  // 按座位找暗恋对象：找不到或该座位没有角色时不判定，避免把暗恋者误算成自身阵营
  const target = (gm.players || []).find((p) => p.seat === crushSeat);
  return target && target.role ? target.role : null;
}

/**
 * 判定人类玩家所属阵营
 *
 * 约定：没有人类玩家、没有角色、角色不在角色表里、或暗恋对象无法判定时返回 null，
 * 该局因此**不进胜负分母**（只落在 total / real / draws 一侧）；否则狼人阵营记 'wolf'、其余记 'good'。
 *
 * @param {object} gm 对局对象
 * @param {object|null} human 人类玩家行
 * @returns {'wolf'|'good'|null} 阵营
 */
function resolveHumanFaction(gm, human) {
  if (!human || !human.role) return null;
  const role = resolveJudgedRole(gm, human);
  if (!role || !ROLES[role]) return null;
  return ROLES[role].category === 'wolf' ? 'wolf' : 'good';
}

/**
 * 构建单份存档的统计行
 *
 * 约定：`bucket` 走共享分桶口径（real/mock/spectate/terminated），观战局=整局没有任何人类玩家，
 * mock 标记取自存档文档；`day` 缺失按 0、`winner` 缺失按 null、`finished` 强制布尔。
 * 人类玩家行按存档里的 isHuman 标记取第一条（一局最多一行）。
 *
 * @param {object} doc 存档文档
 * @param {object} gm 对局对象
 * @returns {{ id: any, day: number, bucket: string, faction: string|null, winner: string|null, finished: boolean }} 统计行
 */
function buildStatsRow(doc, gm) {
  // 人类玩家行：口径按存档里的 isHuman 标记；一局最多一行，取第一条
  const human = (gm.players || []).find((p) => p.isHuman) || null;
  // 观战局：整局没有任何人类玩家（不进胜负分母，只计观战分桶）
  const spectate = !(gm.players || []).some((p) => p.isHuman);
  return {
    id: gm.id,
    day: gm.day || 0,
    bucket: bucketOf({ ...gm, mock: !!doc.mock, spectate }),
    faction: resolveHumanFaction(gm, human),
    winner: gm.winner || null,
    finished: !!gm.finished,
  };
}

/**
 * 扫描存档目录并构建统计行
 *
 * 约定：只统计 `.json` 且非 `experiences.json` 的存档，且必须 `ownerProfileId` 等于目标档案、
 * 必须带 `game` 字段；读不出或形状不符的存档**静默跳过** —— 与统计口径一致：
 * 无法解析的档不进任何分桶，也不进 total。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @returns {object[]} 统计行列表
 */
function collectStatsRows(api, pid) {
  const rows = [];
  for (const f of fs.readdirSync(api.saveDir)) {
    if (!f.endsWith('.json') || f === 'experiences.json') continue;
    const doc = api._readJson(path.join(api.saveDir, f), null);
    if (!doc || doc.ownerProfileId !== pid || !doc.game) continue;
    rows.push(buildStatsRow(doc, doc.game));
  }
  return rows;
}

/**
 * 统计指定分桶的行数
 *
 * 约定：只按 `bucket` 字段相等计数，不看胜负也不看是否结束（分桶口径由 bucketOf 决定）。
 *
 * @param {object[]} rows 统计行
 * @param {string} bucket 分桶标识
 * @returns {number} 行数
 */
function countBucket(rows, bucket) {
  // 分桶计数：仅按 bucket 字段相等判定
  return rows.filter((r) => r.bucket === bucket).length;
}

/**
 * 汇总统计行
 *
 * 统计口径（不可改动）：
 *   · `real` = 分桶为 real **且已结束**的对局；`total` = 全部统计行（含 mock／观战／已终止）；
 *   · `judged` = real 中阵营可判定且 winner 为 wolf/good 的对局，**只有这些进胜负分母**；
 *   · `wins` = judged 中"阵营与获胜方一致"的对局；`losses` = judged - wins；
 *   · `draws` = real - judged（含阵营未知、winner 缺失或平局）；`byBucket` 为各分桶行数。
 *
 * @param {object[]} rows 统计行
 * @returns {{ total: number, real: number, wins: number, losses: number, draws: number, byBucket: object }} 汇总
 */
function summarizeStatsRows(rows) {
  // 真实对局：real 分桶且已结束（mock／观战／已终止不进胜负统计）
  const real = rows.filter((r) => r.bucket === 'real' && r.finished);
  // 可判定胜负：阵营已知且获胜方是狼人或好人（其余算平局/未判定）
  const judged = real.filter((r) => r.faction && (r.winner === 'wolf' || r.winner === 'good'));
  // 胜场：玩家阵营与获胜方一致
  const wins = judged.filter((r) => (r.faction === 'wolf') === (r.winner === 'wolf')).length;
  return {
    total: rows.length,
    real: real.length,
    wins,
    losses: judged.length - wins,
    draws: real.length - judged.length,
    byBucket: {
      real: real.length,
      mock: countBucket(rows, 'mock'),
      spectate: countBucket(rows, 'spectate'),
      terminated: countBucket(rows, 'terminated'),
    },
  };
}

/**
 * 处理 GET /api/profiles/:id/stats 查询档案综合胜负统计
 *
 * 约定：归档档案返回 404（不暴露统计）；成功响应体字段顺序固定为 profileId、nickname，
 * 之后依次是 total、real、wins、losses、draws、byBucket（展开顺序即字段顺序，不得调整）；
 * 任何异常按 `api.statusOf(e, 500)` 转状态码，并且只把异常的 message 交给 `api.json`。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @returns {any} 响应
 */
function handleProfileStats(api, res, pid) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    const summary = summarizeStatsRows(collectStatsRows(api, pid));
    return api.json(res, 200, { profileId: pid, nickname: prof.nickname, ...summary });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

/**
 * 处理 GET /api/profiles/:id/games 分页查询特定档案对局记录
 *
 * 约定：归档档案 404；status 只接受 all/unfinished/finished，非法值 400；offset 缺省 0，
 * limit 缺省 GAMES_PAGE_DEFAULT 且**超出上限即截断**（不报错）；先按 status 过滤再分页，
 * 因此 total 是过滤后的总数、hasMore = offset + limit < total，limit 回显的是截断后的值；
 * 行顺序由 collectProfileGameRows 决定（时间倒序 + 键降序），分页只是切片、不重排。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {URLSearchParams|null} query 查询参数
 * @returns {any} 响应
 */
function handleProfileGames(api, res, pid, query) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    const q = parseGamesListQuery(query);
    if (q.error) return api.json(res, 400, { error: q.error });
    const all = collectProfileGameRows(api, pid, prof);
    // 状态过滤：finished 只留已结束、unfinished 只留未结束，all 不过滤
    const filtered = all.filter((r) => {
      if (q.status === 'finished') return r.finished;
      if (q.status === 'unfinished') return !r.finished;
      return true;
    });
    const paged = filtered.slice(q.offset, q.offset + q.limit);
    return api.json(res, 200, {
      profileId: pid,
      rows: paged,
      total: filtered.length,
      offset: q.offset,
      limit: q.limit,
      hasMore: q.offset + q.limit < filtered.length,
      status: q.status,
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

module.exports = {
  parseTimeValue,
  parsePagingInt,
  parseGamesListQuery,
  collectProfileGameRows,
  handleProfileStats,
  handleProfileGames,
};
