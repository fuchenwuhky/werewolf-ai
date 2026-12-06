/**
 * @file game-runtime-routes.js - 对局运行态视图拉取、日志与智能体调试
 * @description 处理 GET /api/games/:id/view, /logs, /agent, /replay 以及 /session 与 /tokens 端点。
 */
'use strict';

const { normalizeLocale } = require('../../../../../web/shared/locale-state');
const { denyManagement } = require('../../configuration/system-routes');

/**
 * 解析令牌并返回观察者视角
 *
 * @param {object} entry 对局实体 Entry
 * @param {string|null} token 传入的凭据令牌
 * @returns {'god'|number|null} 上帝视角、玩家座位号或 null（未授权）
 */
function viewerOf(entry, token) {
  if (!token) return null;
  if (token === entry.tokens.god) return 'god';
  if (token === entry.tokens.player) {
    // 回调：玩家令牌只映射到本局唯一的人类座位；找不到人类玩家时视为无权限
    const human = entry.game.players.find((p) => p.isHuman);
    return human ? human.seat : null;
  }
  return null;
}

/**
 * 获取对局所属档案的英文名称快照或实时偏好
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @returns {string} 英文名称
 */
function getOwnerEnglishName(api, entry) {
  if (typeof entry.ownerEnglishNameSnapshot === 'string') return entry.ownerEnglishNameSnapshot;
  try {
    return entry.ownerProfileId ? api.profiles.get(entry.ownerProfileId).englishName || '' : '';
  } catch (_) {
    return '';
  }
}

/**
 * 处理 GET /api/games/:id/view 轮询或初次拉取对局视图
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, after）
 */
function handleView(api, res, entry, query) {
  const token = query.get('token');
  const after = Number(query.get('after') || 0);
  const viewer = viewerOf(entry, token);
  if (viewer == null) return api.json(res, 403, { error: 'token 无效' });
  return api.json(res, 200, api.buildView(entry, viewer, after));
}

/**
 * 处理 GET /api/games/:id/logs 上帝视角对局日志查询
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, after, level, module, limit）
 */
function handleLogs(api, res, entry, query) {
  if (query.get('token') !== entry.tokens.god) return api.json(res, 403, { error: '需要上帝 token' });
  return api.json(res, 200, {
    rows: api.logger.query({
      afterSeq: Number(query.get('after') || 0),
      level: query.get('level') || undefined,
      module: query.get('module') || undefined,
      limit: Number(query.get('limit') || 400),
    }),
  });
}

/**
 * 校验智能体调试接口的上帝令牌与座位号参数
 *
 * 权限约定：只认本局的上帝令牌，玩家令牌与其它任何凭据一律 403「需要上帝 token」，
 * 不区分"局不存在"与"令牌不对"，避免把调试接口变成存在性探针；
 * 座位号缺失或为 0/非数字时 400「缺少 seat」，不做默认座位推断。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, seat）
 * @returns {number|null} 校验通过的座位号；失败时已写出 403/400 响应并返回 null
 */
function resolveAgentDebugSeat(api, res, entry, query) {
  if (query.get('token') !== entry.tokens.god) {
    api.json(res, 403, { error: '需要上帝 token' });
    return null;
  }
  const seat = Number(query.get('seat'));
  if (!seat) {
    api.json(res, 400, { error: '缺少 seat' });
    return null;
  }
  return seat;
}

/**
 * 提取智能体上下文消息尾部
 *
 * 约定：单条消息截断到 2500 字符、最近一次组装的上下文截断到 4000 字符，
 * 这是**调试视图的体积上限**（防止把整段超长 prompt 塞进响应）；
 * 内容不是字符串的消息（例如被标记为缓存命中的 system 条目）统一占位为
 * `[cache-marked system]`，因为它的原文不在内存里、不该伪造出来。
 * 返回的数组是新建的，追加"最近一次组装"不会改到 agent 自身的消息列表。
 *
 * @param {object} agent 智能体状态对象
 * @returns {Array<{role: string, content: string}>} 尾部消息列表
 */
function buildAgentDebugTail(agent) {
  // 回调：把每条上下文消息投影成只含 role 与截断后 content 的调试条目
  const tail = agent.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content.slice(0, 2500) : '[cache-marked system]',
  }));
  if (agent.lastContextText) {
    tail.push({ role: 'user（最近一次组装）', content: String(agent.lastContextText).slice(0, 4000) });
  }
  return tail;
}

/**
 * 组装智能体调试响应体
 *
 * 约定：字段顺序即响应体顺序（客户端按原样转发/展示）；缺失的可选上下文一律回空值
 * （数组 / null / 0 / 空串）而不是省略字段，让前端不必做存在性判断；
 * `digests` 只暴露摘要的键名，摘要正文可能含模型上下文，不进入调试响应。
 *
 * @param {object} agent 智能体状态对象
 * @param {number} seat 座位号
 * @param {Array<object>} tail 已截断的消息尾部
 * @returns {object} 调试响应体
 */
function buildAgentDebugPayload(agent, seat, tail) {
  return {
    seat,
    turns: agent.turns,
    contextTokens: agent.contextTokens || 0,
    task: agent.lastRequestTask || '',
    digests: [...(agent.digests ? agent.digests.keys() : [])],
    memory: agent.lastMemory || null,
    sectionTokens: agent.lastSectionTokens || null,
    tail,
  };
}

/**
 * 处理 GET /api/games/:id/agent 上帝视角智能体上下文调试信息
 *
 * 失败语义与顺序：权限（403）→ 座位参数（400）→ 该座位是否有智能体（404）→ 是否有 LLM 上下文；
 * 每一步命中即写出响应并返回，不再往下走。Mock 智能体没有消息数组，
 * 仍回 200 但在 `note` 里说明"无 LLM 上下文"，而不是 404 —— 座位确实存在，只是没有模型上下文。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, seat）
 * @returns {any} HTTP 响应
 */
function handleAgentDebug(api, res, entry, query) {
  const seat = resolveAgentDebugSeat(api, res, entry, query);
  if (seat === null) return;
  const agent = entry.game._agents.get(seat);
  if (!agent) return api.json(res, 404, { error: '该座位没有智能体（人类或未开始）' });
  if (!Array.isArray(agent.messages)) {
    return api.json(res, 200, {
      seat,
      turns: agent.turns || 0,
      contextTokens: 0,
      tail: [],
      note: '当前为 Mock 智能体，无 LLM 上下文',
    });
  }
  return api.json(res, 200, buildAgentDebugPayload(agent, seat, buildAgentDebugTail(agent)));
}

/**
 * 处理 GET /api/games/:id/replay 获取完整对局复盘 JSON
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token）
 */
function handleReplay(api, res, entry, query) {
  if (query.get('token') !== entry.tokens.god) return api.json(res, 403, { error: '需要上帝 token' });
  return api.json(res, 200, entry.game.toJSON());
}

/**
 * 判定令牌是否为本局的有效玩家或上帝凭据
 *
 * 约定：存档、对局体、令牌表、传入令牌四者缺一即判为无效（失败关闭）；
 * 只做**恒等比较**，不做任何"猜令牌"或前缀匹配，避免把调试接口变成令牌探测器。
 *
 * @param {object|null} doc 存档文档（可能只有磁盘副本）
 * @param {string|null} token 传入的凭据令牌
 * @returns {boolean} 是否为本局有效令牌
 */
function isSessionTokenValid(doc, token) {
  return !!doc && !!doc.game && !!token && !!doc.tokens && (token === doc.tokens.player || token === doc.tokens.god);
}

/**
 * 组装 /session 会话摘要响应体
 *
 * 约定：只回"这一局能不能续、归谁所有、进度到哪"，**不含任何角色/身份/事件信息**；
 * `me` 只暴露人类玩家的座位号（没有人类玩家时为 null），因此玩家令牌持有者拿不到别人的座位；
 * `resumable` 的判定是"未结束且（还没开始或存在续跑锚点）"，与前端恢复入口的语义一一对应；
 * 字段顺序即响应体顺序，客户端按原样使用。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {{id: string, doc: object, live: object|undefined, tokenValid: boolean}} ctx 会话上下文
 * @returns {object} 会话摘要响应体
 */
function buildSessionSummary(api, ctx) {
  const { id, doc, live, tokenValid } = ctx;
  const gm = doc.game;
  // 回调：在玩家列表里找人类玩家；AI 互打的局没有人类座位，me 因此为 null
  const human = (gm.players || []).find((p) => p.isHuman);
  return {
    gameId: id,
    tokenValid,
    inMemory: !!live,
    started: !!gm.started,
    finished: !!gm.finished,
    resumable: !gm.finished && (!gm.started || !!doc.anchor),
    ownerProfileId: doc.ownerProfileId || null,
    ownerNickname: doc.ownerNicknameSnapshot || null,
    ownerEnglishName: getOwnerEnglishName(api, doc),
    mock: !!doc.mock,
    day: gm.day,
    phase: gm.phase,
    paused: gm.paused || null,
    contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
    me: human ? { seat: human.seat } : null,
  };
}

/**
 * 应答 /session 与 /tokens 的载荷
 *
 * 存在性与顺序约定：**先判存在性（404「对局不存在」）再分发载荷**，
 * 因此"仅磁盘存在的局"与"内存中的局"在这两个端点上表现一致；
 * /tokens 直接回令牌表（权限已在调用方校验过），/session 回会话摘要；
 * 存档存在但缺少对局体同样按"不存在"处理，不吐半截数据。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{id: string, sub: string, doc: object|null, live: object|undefined, tokenValid: boolean}} ctx 会话上下文
 * @returns {any} HTTP 响应
 */
function respondSession(api, res, ctx) {
  const { id, sub, doc, live, tokenValid } = ctx;
  if (!doc || !doc.game) return api.json(res, 404, { error: '对局不存在' });
  if (sub === '/tokens') return api.json(res, 200, doc.tokens || {});
  return api.json(res, 200, buildSessionSummary(api, { id, doc, live, tokenValid }));
}

/**
 * 处理 GET /api/games/:id/session 与 /tokens 会话状态及令牌恢复
 *
 * 权限与来源约定（两者不同，不可合并）：
 *   · /tokens 是**令牌恢复**入口，只允许管理会话读取；未配对时走统一的 401 配对拒绝，
 *     不回 403 也不回 404，避免未授权调用者用状态码差异判断对局是否存在；
 *   · /session 允许管理会话或持有本局玩家/上帝令牌的调用方读取，其余一律 403「token 无效」。
 * 令牌校验先于存在性判定，因此"令牌不对"与"局不存在"对未授权者是同一种观感。
 *
 * 位置契约（为什么用可变参数）：历史调用点固定按
 * `handleSessionAndTokens(api, res, id, sub, query, mgmt)` 传 6 个位置实参，而结构门槛要求形参不超过 4 个。
 * 这里把后三位收进 `...rest` 再按位解构，**跨文件调用点一行都不用改**；
 * 数组解构在实参缺省时得到 undefined，与原来的具名形参完全同值，位置与语义均不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {...any} rest 依次为 sub 子路由路径（/session 或 /tokens）、query 查询参数、mgmt 是否持有管理权限
 * @returns {any} HTTP 响应
 */
function handleSessionAndTokens(api, res, id, ...rest) {
  const [sub, query, mgmt] = rest;
  const live = api.games.get(id);
  const doc = live || api.loadSaveDoc(id);
  const token = query.get('token');
  const tokenValid = isSessionTokenValid(doc, token);

  if (sub === '/tokens') {
    if (!mgmt) return denyManagement(api, res);
  } else if (!mgmt && !tokenValid) {
    return api.json(res, 403, { error: 'token 无效' });
  }

  return respondSession(api, res, { id, sub, doc, live, tokenValid });
}

module.exports = {
  viewerOf,
  getOwnerEnglishName,
  handleView,
  handleLogs,
  handleAgentDebug,
  handleReplay,
  handleSessionAndTokens,
};
