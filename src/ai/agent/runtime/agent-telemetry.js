/**
 * agent-telemetry.js — AI 决策遥测统计、延迟追踪与前缀缓存命中审计
 *
 * 负责收集每次决策调用的 Prompt/Completion/Cached Token 消耗，
 * 记录首字延迟 (TTFT) 与端到端耗时指标，并监控前缀缓存命中状态。
 */
'use strict';

const llm = require('../../gateway/llm/llm');
const ctx = require('../../context/context');

/** 累加 token 与流式调用统计 */
function addTokenStats(g, out) {
  g.llmStats.calls++;
  g.llmStats.promptTokens += out.usage.promptTokens;
  g.llmStats.cachedTokens += out.usage.cachedTokens;
  g.llmStats.completionTokens += out.usage.completionTokens;
  if (out.streamed) g.llmStats.streamedCalls = (g.llmStats.streamedCalls || 0) + 1;
}

/** 累加端到端延迟并维护最近 300 条滑动窗口 */
function addLatencyStats(g, out) {
  if (out.latencyMs == null) return;
  g.llmStats.latencyMsTotal = (g.llmStats.latencyMsTotal || 0) + out.latencyMs;
  g.llmStats.latencyMsMax = Math.max(g.llmStats.latencyMsMax || 0, out.latencyMs);
  if (!g.llmStats.latencies) g.llmStats.latencies = [];
  g.llmStats.latencies.push(out.latencyMs);
  if (g.llmStats.latencies.length > 300) g.llmStats.latencies.shift();
}

/** 累加预算档位分布 */
function addTierStats(g, plan) {
  if (!plan?.tier) return;
  if (!g.llmStats.byTier) g.llmStats.byTier = {};
  g.llmStats.byTier[plan.tier] = (g.llmStats.byTier[plan.tier] || 0) + 1;
}

/** 记录本次结构化输出级别 */
function setStructuredLevel(agent, out, request) {
  const g = agent.game;
  g.llmStats.structuredLevel = out.structuredLevel || llm.currentStructuredMode(agent.llmCfg, ctx.taskModel(request.task, agent.llmCfg));
}

/** 累加首字延迟 */
function addTtftStats(g, out) {
  if (out.ttftMs == null) return;
  g.llmStats.ttftMsTotal = (g.llmStats.ttftMsTotal || 0) + out.ttftMs;
  g.llmStats.ttftCount = (g.llmStats.ttftCount || 0) + 1;
  if (out.ttftMs > (g.llmStats.ttftMsMax || 0)) g.llmStats.ttftMsMax = out.ttftMs;
}

/** 前缀缓存命中率过低时告警一次（每局最多一次） */
function warnCacheMiss(agent, seat, request, out) {
  const g = agent.game;
  const hit = out.usage.promptTokens ? out.usage.cachedTokens / out.usage.promptTokens : 1;
  if (!agent._cacheWarned && g.llmStats.calls > 4 && out.usage.promptTokens > 4000 && hit < 0.25) {
    agent._cacheWarned = true;
    agent.logger?.warn('ai', `${seat}号 本次未命中前缀缓存（${Math.round(hit * 100)}%，${out.usage.cachedTokens}/${out.usage.promptTokens} tokens）——常见于换天后/该角色首次调用/长时间空闲后的第一次，属正常冷启动；本局不再重复提醒`, { task: request.task, seat });
  }
}

/** 记录本次回复的调试日志 */
function logDecisionDebug(agent, out, built, { seat, request }) {
  if (!agent.logger) return;
  agent.logger.debug('ai', `${seat}号 ${request.task} 模型回复：${(out.content || '').slice(0, 200)}`, {
    seat,
    task: request.task,
    contextTokens: built.tokens,
    trimmed: !!built.trimmed,
    promptTokens: out.usage.promptTokens,
    cachedTokens: out.usage.cachedTokens,
  });
}

/**
 * 更新决策遥测统计指标
 * @param {object} input { agent, out, plan, built, seat, request }
 */
function recordDecisionTelemetry({ agent, out, plan, built, seat, request }) {
  const g = agent.game;
  agent.lastPromptTokens = out.usage.promptTokens;
  addTokenStats(g, out);
  addLatencyStats(g, out);
  addTierStats(g, plan);
  setStructuredLevel(agent, out, request);
  addTtftStats(g, out);
  warnCacheMiss(agent, seat, request, out);
  logDecisionDebug(agent, out, built, { seat, request });
}

module.exports = {
  recordDecisionTelemetry,
};
