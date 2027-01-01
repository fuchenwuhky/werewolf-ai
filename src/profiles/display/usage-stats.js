/**
 * @file usage-stats.js - 结算视图与历史摘要共用的公开聚合用量投影
 * @description 只输出四个计数（调用/输入/缓存/输出），绝不带内部统计对象或任何密钥。
 *   终局视图（view-builder）与历史分页（profile-history-routes）必须使用同一口径。
 */
'use strict';

/** 归一成非负整数 */
function count(value) {
  return Math.max(0, Number(value) || 0);
}

/**
 * 把引擎 llmStats 投影成对外公开的聚合用量：只保留四个计数。
 *
 * @param {object|undefined} stats 引擎 llmStats（或已保存对局上的 llmStats）
 * @returns {{calls:number,promptTokens:number,cachedTokens:number,completionTokens:number}|undefined}
 *   没有统计数据时返回 undefined（JSON 序列化后字段消失）
 */
function publicUsageStats(stats) {
  if (!stats) return undefined;
  return {
    calls: count(stats.calls),
    promptTokens: count(stats.promptTokens),
    cachedTokens: count(stats.cachedTokens),
    completionTokens: count(stats.completionTokens),
  };
}

/**
 * 从已结束对局（或存档文档的 game 字段）取 llmStats 并投影成公开聚合用量；
 * 没有对局或没有统计数据时返回 undefined。
 *
 * @param {object|undefined} game 已结束对局／存档中的 game 对象
 * @returns {{calls:number,promptTokens:number,cachedTokens:number,completionTokens:number}|undefined}
 */
function usageStatsOf(game) {
  return publicUsageStats(game && game.llmStats);
}

module.exports = { publicUsageStats, usageStatsOf };
