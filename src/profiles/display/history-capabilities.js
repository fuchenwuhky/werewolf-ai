/**
 * @file 历史查看／编辑的短期租约（lease）。
 *
 * 语义要点（改动前请先读这里）：
 *   · **不是对局令牌**：这些租约只用于"读／改某局历史"，**不持久化**，也不授予任何引擎动作权限；
 *   · **内存态、有上限、有 TTL**：超上限直接拒绝（429）而不是无限增长；过期即失效；
 *   · **只存摘要**：内存里放的是 token 的 sha256，原文不落地；token 只在签发时返回一次；
 *   · **不提供"存在性预言机"**：吊销对不存在的租约也静默成功，读失败一律同一种 403，
 *     不区分"没这个租约"与"不是你的租约"，避免被用来探测他人局是否存在。
 */
'use strict';
const crypto = require('node:crypto');
const { fail } = require('./history-displays');
const TTL_MS = 5 * 60 * 1000, MAX_LEASES = 128;

/**
 * token → 摘要（sha256 十六进制）。
 *
 * 内存里只留摘要：即使进程内存被读取，也拿不到可用的 token 原文。
 *
 * @param {string} token 租约令牌
 * @returns {string} 十六进制摘要
 */
const digest = token => crypto.createHash('sha256').update(token).digest('hex');

/** Read/edit history leases are not live game tokens. Nothing is persisted or grants engine actions. */
class HistoryCapabilities {
  /**
   * @param {{clock?: Function}} [opts] 可注入时钟（测试用）
   */
  constructor({ clock = Date.now } = {}) { this.clock = clock; this.leases = new Map(); }

  /**
   * 签发一个历史查看／编辑租约。
   *
   * 先做惰性清理（删掉已过期的），再判上限：**先清后判**才能让"上限"反映真实在用数量，
   * 否则过期的租约会永久占位、把上限耗尽。
   *
   * @param {{profileId: string, gameId: string, scope: string, sourceIdentity: string}} spec 租约主体与范围
   * @returns {{token: string, viewerScope: string, expiresAt: number}} 令牌（仅此一次返回原文）与到期时刻
   */
  issue({ profileId, gameId, scope, sourceIdentity }) {
    const now = this.clock();
    // 惰性清理：过期的先删，避免占用上限
    for (const [key, lease] of this.leases) if (lease.expiresAt <= now) this.leases.delete(key);
    if (this.leases.size >= MAX_LEASES) throw fail(429, 'HISTORY_PRIVATE_ACCESS_LIMIT');
    const token = crypto.randomBytes(32).toString('base64url'), expiresAt = now + TTL_MS;
    this.leases.set(digest(token), { profileId, gameId, scope, sourceIdentity, expiresAt });
    return { token, viewerScope: scope, expiresAt };
  }

  /**
   * 校验租约并返回它；任何不满足都抛同一种 403。
   *
   * 三件事必须同时成立：令牌形态合法、租约存在、且**归属的档案与对局都对得上**。
   * 过期的顺手删除。失败一律同码同文案（不给存在性预言机）。
   *
   * @param {string} token 租约令牌
   * @param {string} profileId 请求方档案
   * @param {string} gameId 目标对局
   * @returns {object} 租约内容
   */
  read(token, profileId, gameId) {
    // 形态先挡掉：base64url(32 字节) 固定 43 个字符，形状不对就不必查表
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    const key = digest(token), lease = this.leases.get(key);
    if (!lease || lease.profileId !== profileId || lease.gameId !== gameId) throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    if (lease.expiresAt <= this.clock()) { this.leases.delete(key); throw fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED'); }
    return lease;
  }

  /**
   * 吊销租约（**幂等**，且不暴露租约是否存在）。
   *
   * 先按正常路径校验归属，通过才删；任何失败都静默——否则调用方可以靠"吊销是否报错"
   * 判断某个令牌是否真实存在。
   *
   * @param {string} token 租约令牌
   * @param {string} profileId 请求方档案
   * @param {string} gameId 目标对局
   * @returns {void}
   */
  revoke(token, profileId, gameId) {
    try { this.read(token, profileId, gameId); this.leases.delete(digest(token)); } catch (_) { /* Idempotent, no existence oracle. */ }
  }
}
module.exports = { HistoryCapabilities, TTL_MS, MAX_LEASES };
