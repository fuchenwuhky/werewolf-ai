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
 * 处理 GET /api/games/:id/agent 上帝视角智能体上下文调试信息
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, seat）
 */
function handleAgentDebug(api, res, entry, query) {
  if (query.get('token') !== entry.tokens.god) return api.json(res, 403, { error: '需要上帝 token' });
  const seat = Number(query.get('seat'));
  if (!seat) return api.json(res, 400, { error: '缺少 seat' });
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
  const tail = agent.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content.slice(0, 2500) : '[cache-marked system]',
  }));
  if (agent.lastContextText) {
    tail.push({ role: 'user（最近一次组装）', content: String(agent.lastContextText).slice(0, 4000) });
  }
  return api.json(res, 200, {
    seat,
    turns: agent.turns,
    contextTokens: agent.contextTokens || 0,
    task: agent.lastRequestTask || '',
    digests: [...(agent.digests ? agent.digests.keys() : [])],
    memory: agent.lastMemory || null,
    sectionTokens: agent.lastSectionTokens || null,
    tail,
  });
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
 * 处理 GET /api/games/:id/session 与 /tokens 会话状态及令牌恢复
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {string} sub 子路由路径（/session 或 /tokens）
 * @param {URLSearchParams} query 查询参数
 * @param {boolean} mgmt 是否持有管理权限
 */
function handleSessionAndTokens(api, res, id, sub, query, mgmt) {
  const live = api.games.get(id);
  const doc = live || api.loadSaveDoc(id);
  const token = query.get('token');
  const tokenValid =
    !!doc && !!doc.game && !!token && !!doc.tokens && (token === doc.tokens.player || token === doc.tokens.god);

  if (sub === '/tokens') {
    if (!mgmt) return denyManagement(api, res);
  } else if (!mgmt && !tokenValid) {
    return api.json(res, 403, { error: 'token 无效' });
  }

  if (!doc || !doc.game) return api.json(res, 404, { error: '对局不存在' });
  if (sub === '/tokens') return api.json(res, 200, doc.tokens || {});

  const gm = doc.game;
  const human = (gm.players || []).find((p) => p.isHuman);
  return api.json(res, 200, {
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
  });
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
