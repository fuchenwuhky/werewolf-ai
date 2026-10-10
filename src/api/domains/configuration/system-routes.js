/**
 * @file system-routes.js - 系统元数据与认证配对路由
 * @description 处理 GET /api/meta 元数据查询、GET/POST /api/auth/* 配对与会话管理端点。
 */
'use strict';

const { isTrustedOrigin } = require('../../../platform/security/auth');
const { ROLES, BOARDS } = require('../../../engine/rules/roles');
const { DEFAULT_RULES, RULE_META } = require('../../../engine/rules/rules');
const { ALL: NAME_POOL } = require('../../../ai/agent/persona/names');
const { PERSONALITIES } = require('../../../ai/agent/persona/personalities');
const { STRATEGY_TEMPLATES } = require('../../../ai/agent/persona/strategies');
const { PACES } = require('../../../platform/config/config');
const { roleArtMap } = require('../../constants');
const { checkRateAllow } = require('../../transport/rate-limiter');
const { productVersion } = require('../../../../release-version.json');

/**
 * 拒绝管理请求，统一返回 401 并指示客户端进行配对
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @returns {false} 永远返回 false 方便调用链短路
 */
function denyManagement(api, res) {
  api.json(res, 401, { error: '需要管理会话（局域网访问请先配对）', auth: 'pairing' });
  return false;
}

/**
 * 处理 GET /api/meta 请求，下发全部静态角色、板子、规则开关、人设与资源元数据
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @returns {void}
 */
function handleMeta(api, req, res) {
  const targetRes = res || req;
  return api.json(targetRes, 200, {
    version: productVersion,
    roles: ROLES,
    boards: BOARDS,
    ruleMeta: RULE_META,
    defaultRules: DEFAULT_RULES,
    names: NAME_POOL,
    namesByLocale: {
      'zh-CN': NAME_POOL,
      // 英文名由共享模块按同一份名字池映射得到：保持中英一一对应，避免两边名单漂移
      'en-US': NAME_POOL.map((name) => require('../../../../web/ai-cast').displayName(name, 'en-US')),
    },
    // 只投影前端需要的三个字段（id/name/tag）：人格模板的其余内部字段不下发
    personas: PERSONALITIES.map((p) => ({ id: p.id, name: p.name, tag: p.tag })),
    roleStrategies: STRATEGY_TEMPLATES,
    roleArt: roleArtMap(),
    // 档位以"id + 展示文案 + 参数值"三元组下发，前端据此显示且不重复维护一份参数表
    paces: Object.entries(PACES).map(([id, p]) => ({ id, label: p.label, desc: p.desc, values: p.values })),
  });
}

/**
 * 处理 GET /api/auth/pairing 配对码查询
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleAuthPairing(api, req, res) {
  if (api.auth.isManagement(req)) {
    try {
      api.auth.newPairingCode();
    } catch (_) {
      /* 节流窗口内沿用当前有效码 */
    }
    const cur = api.auth.currentCode();
    return api.json(res, 200, {
      needed: api.auth.enabled,
      code: cur ? cur.code : null,
      expiresInMs: cur ? cur.expiresInMs : null,
    });
  }
  return api.json(res, 200, { needed: api.auth.enabled, code: null });
}

/**
 * 处理 POST /api/auth/pair 设备配对
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
async function handleAuthPair(api, req, res) {
  if (!isTrustedOrigin(req)) return api.json(res, 403, { error: 'Origin 不受信任' });
  if (!checkRateAllow(api._rateBuckets, req, 'pair', 10)) {
    return api.json(res, 429, { error: '尝试过于频繁，请稍后再试' });
  }
  const body = await api.readBody(req);
  try {
    const sid = api.auth.pair(body.code);
    res.setHeader('Set-Cookie', api.auth.sessionCookie(sid));
    return api.json(res, 200, { ok: true });
  } catch (e) {
    return api.json(res, 403, { error: e.message, auth: 'pairing' });
  }
}

/**
 * 处理 POST /api/auth/unpair 解除配对
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleAuthUnpair(api, req, res) {
  if (!isTrustedOrigin(req)) return api.json(res, 403, { error: 'Origin 不受信任' });
  api.auth.revoke(api.auth.sessionIdFrom(req));
  res.setHeader('Set-Cookie', 'ww_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  return api.json(res, 200, { ok: true });
}

/**
 * 认证相关端点主分发器
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 请求路径
 * @returns {Promise<any>|null} 若命中则返回响应 Promise，否则返回 null
 */
function dispatchAuth(api, req, res, pathname) {
  const method = req.method;
  if (pathname === '/api/auth/pairing' && method === 'GET') {
    return handleAuthPairing(api, req, res);
  }
  if (pathname === '/api/auth/pair' && method === 'POST') {
    return handleAuthPair(api, req, res);
  }
  if (pathname === '/api/auth/unpair' && method === 'POST') {
    return handleAuthUnpair(api, req, res);
  }
  return null;
}

module.exports = {
  denyManagement,
  handleMeta,
  dispatchAuth,
};
