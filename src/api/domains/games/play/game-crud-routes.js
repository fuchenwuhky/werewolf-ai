/**
 * @file game-crud-routes.js - 对局列表与全局统计路由
 * @description 对局与全局统计路由模块：
 *  - GET /api/games: 获取本地所有存档的元信息摘要（状态、板子人数、更新时间等）
 *  - GET /api/stats: 获取跨局汇总统计数据（胜率、天数分布、板子分布、经验池规模）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeLocale } = require('../../../../../web/shared/locale-state');

/**
 * 列出存档目录下的对局存档文件名
 *
 * 约定：只取 `.json`，并排除经验池文件 `experiences.json`（它不是对局存档）。
 * 只读目录、不解析内容，也不做排序（顺序由调用方决定）；目录不可读时异常上抛，
 * 由调用方按"整体失败"处理，避免把空列表冒充成"没有存档"。
 *
 * @param {string} dir 存档目录绝对路径
 * @returns {string[]} 存档文件名（不含路径）
 */
function listSaveFiles(dir) {
  // 单行箭头回调：只保留 .json 且不是经验池文件
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'experiences.json');
}

/**
 * 读取单个存档文件并取出其中的对局对象
 *
 * 兼容约定：文件里可能是 `{ game: {...} }`（新格式），也可能直接就是对局对象（旧格式），
 * 两者都归一成"对局对象"返回。失败语义：读取或解析失败一律返回 null，由调用方跳过——
 * 单个坏档不得中断整表统计与列表，也不得把坏档冒充成一场空局。
 *
 * @param {string} dir 存档目录绝对路径
 * @param {string} file 存档文件名
 * @returns {object|null} 对局对象；读取或解析失败返回 null
 */
function readSaveGame(dir, file) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    return j.game || j;
  } catch (_) {
    // 单档损坏（截断/非法 JSON）：按"无此存档"处理，不中断整体流程
    return null;
  }
}

/**
 * 按胜方归类累计胜场
 *
 * 约定：只认 good/wolf/draw 三种取值；draw 首次出现时才建立 draws 字段；
 * 其余取值（含字段缺失）一律忽略，既不抛错也不改动其它计数。
 *
 * @param {object} agg 汇总累加器（就地修改）
 * @param {string} winner 存档记录的胜方
 */
function countWinner(agg, winner) {
  if (winner === 'good') agg.goodWins += 1;
  else if (winner === 'wolf') agg.wolfWins += 1;
  else if (winner === 'draw') agg.draws = (agg.draws || 0) + 1;
}

/**
 * 把单个存档计入跨局汇总
 *
 * 口径约定：场次 games 对**每个已成功解析的存档**都加一（含未开局的空局）；
 * 只有 finished 的存档才计入 finished、胜方分布与生存天数（天数就地累加到 state.daysSum）；
 * 只有已开局且有 board 的存档才计入板子人数分布，人数取板子各角色配额之和。
 * 本函数就地修改入参、无返回值；单个字段异常由调用方兜住，不影响其它存档。
 *
 * @param {object} agg 汇总累加器（就地修改）
 * @param {{daysSum: number}} state 循环状态（就地累加生存天数）
 * @param {object} g 存档中的对局对象
 */
function accumulateSave(agg, state, g) {
  agg.games += 1;
  if (g.finished) {
    agg.finished += 1;
    state.daysSum += g.day || 0;
    countWinner(agg, g.winner);
  }
  if (g.started && g.board) {
    // 单行箭头回调：把板子各角色配额相加，得到本局总人数
    const size = Object.values(g.board).reduce((a, b) => a + b, 0);
    agg.boards[`${size}人`] = (agg.boards[`${size}人`] || 0) + 1;
  }
}

/**
 * 获取跨局统计汇总
 *
 * 聚合 saves 目录下的全部历史存档，统计总场次、完赛数、胜负分布、平均生存天数与经验池条目。
 * 顺序约定：先逐个存档累加，最后统一算平均天数（保留 1 位小数，无完赛存档时为 0）。
 * 失败语义：单个坏档静默跳过（不计入任何计数）；存档目录整体不可读时回退为
 * `{ games: 0, experiences: {} }`，且仍以 200 返回——这是既有契约，前端按"暂无统计"渲染。
 *
 * @param {import('../api').Api} api Api 实例引用
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleStats(api, res) {
  try {
    const agg = {
      games: 0,
      finished: 0,
      goodWins: 0,
      wolfWins: 0,
      avgDays: 0,
      boards: {},
      experiences: api.experience.stats(),
    };
    const state = { daysSum: 0 };
    for (const f of listSaveFiles(api.saveDir)) {
      const g = readSaveGame(api.saveDir, f);
      if (!g) continue;
      try {
        accumulateSave(agg, state, g);
      } catch (_) {
        // 单档数据异常：静默跳过该档，继续统计其余存档（与逐档兜底的既有语义一致）
      }
    }
    agg.avgDays = agg.finished ? Math.round((state.daysSum / agg.finished) * 10) / 10 : 0;
    return api.json(res, 200, agg);
  } catch (e) {
    // 目录级失败（如存档目录不可读）：按既有契约回 200 空统计，不把 500 抛给前端
    return api.json(res, 200, { games: 0, experiences: {} });
  }
}

/**
 * 判断存档是否可恢复继续（列表里的 resumable 标记）
 *
 * 约定：未完赛，且（未开局或带锚点），且（不在内存中或处于暂停态）——三者同时成立才可恢复。
 * 即：已结束的不可恢复；在内存中运行且未暂停的无需走存档恢复；既未开局又无锚点的没有推进依据。
 *
 * @param {object} g 存档中的对局对象
 * @param {object} j 存档外层文档
 * @param {import('../api').Api} api Api 实例引用
 * @returns {boolean} 是否可恢复
 */
function isResumable(g, j, api) {
  // 未完赛是前提：已结束的存档不可恢复
  if (g.finished) return false;
  // 未开局或带锚点，才具备恢复所需的推进依据
  if (!g.started || j.anchor) {
    // 已在内存中运行且未暂停的对局无需走存档恢复
    return !api.games.has(g.id) || !!g.paused;
  }
  return false;
}

/**
 * 构建单条存档列表行
 *
 * 字段口径：id/day/phase/finished/started/winner/winReason/terminated/terminationReason 取自存档内对局；
 * inMemory 表示该局当前是否在内存中；ownerProfileId 与 ownerNickname 缺省为 null；
 * ownerEnglishName 由 api 归一；mock 归一为布尔；contentLocale 用 normalizeLocale 兜底 zh-CN；
 * resumable 见 isResumable；seats 取玩家数（无 players 记 0）；date 取**文件修改时间**，供列表倒序排序。
 * 失败语义：读取或解析失败返回 null，由调用方剔除，不冒充成一条空记录。
 *
 * @param {import('../api').Api} api Api 实例引用
 * @param {string} file 存档文件名
 * @returns {object|null} 列表行；读取或解析失败返回 null
 */
function buildSaveRow(api, file) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(api.saveDir, file), 'utf8'));
    const g = j.game || j; // 兼容新旧存档格式
    return {
      id: g.id,
      day: g.day,
      phase: g.phase,
      finished: g.finished,
      started: !!g.started,
      inMemory: api.games.has(g.id),
      winner: g.winner,
      winReason: g.winReason,
      contentLocale: normalizeLocale(g.contentLocale, 'zh-CN'),
      terminated: g.terminated,
      terminationReason: g.terminationReason,
      paused: g.paused || null,
      ownerProfileId: j.ownerProfileId || null,
      ownerNickname: j.ownerNicknameSnapshot || null,
      ownerEnglishName: api.ownerEnglishName(j),
      mock: !!j.mock,
      resumable: isResumable(g, j, api),
      seats: g.players ? g.players.length : 0,
      date: fs.statSync(path.join(api.saveDir, file)).mtime,
    };
  } catch (_) {
    // 坏档/半写档：返回 null，由调用方剔除，不影响其它存档行
    return null;
  }
}

/**
 * 获取本地对局存档列表
 *
 * 返回所有已持久化的对局元信息（玩家归属、胜负状态、可恢复标记等），响应体固定为 `{ rows }`。
 * 顺序约定：先逐档构建（损坏存档得 null），剔除 null 后按文件修改时间**倒序**，最新存档排在最前。
 * 失败语义：存档目录整体不可读时回退为 `{ rows: [] }`，且仍以 200 返回（既有契约）。
 *
 * @param {import('../api').Api} api Api 实例引用
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleListSaves(api, res) {
  try {
    const rows = listSaveFiles(api.saveDir)
      // 单行箭头回调：逐档构建元信息行，损坏存档由 buildSaveRow 返回 null
      .map((f) => buildSaveRow(api, f))
      .filter(Boolean)
      // 单行箭头回调：按文件修改时间倒序，最新存档排在最前
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    return api.json(res, 200, { rows });
  } catch (e) {
    // 目录级失败：按既有契约回 200 空列表
    return api.json(res, 200, { rows: [] });
  }
}

module.exports = {
  handleStats,
  handleListSaves,
};
