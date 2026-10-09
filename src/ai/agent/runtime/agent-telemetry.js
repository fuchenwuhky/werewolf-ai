/**
 * agent-telemetry.js — AI 决策遥测统计、延迟追踪与前缀缓存命中审计
 *
 * 负责收集每次决策调用的 Prompt/Completion/Cached Token 消耗，
 * 记录首字延迟 (TTFT) 与端到端耗时指标，并监控前缀缓存命中状态。
 */
'use strict';

const llm = require('../../gateway/llm/llm');
const ctx = require('../../context/context');

/**
 * 更新决策遥测统计指标
 * @param {object} agent - Agent 实例
 * @param {object} out - LLM 完成响应
 * @param {object} plan - 思考预算计划
 * @param {object} built - 裁剪后的上下文信息
 * @param {number} seat - 玩家座位号
 * @param {object} request - 决策请求
 */
function recordDecisionTelemetry(agent, out, plan, built, seat, request) {
  const g = agent.game;
  agent.lastPromptTokens = out.usage.promptTokens;
  g.llmStats.calls++;
  g.llmStats.promptTokens += out.usage.promptTokens;
  g.llmStats.cachedTokens += out.usage.cachedTokens;
  g.llmStats.completionTokens += out.usage.completionTokens;
  if (out.streamed) g.llmStats.streamedCalls = (g.llmStats.streamedCalls || 0) + 1;

  if (out.latencyMs != null) {
    g.llmStats.latencyMsTotal = (g.llmStats.latencyMsTotal || 0) + out.latencyMs;
    g.llmStats.latencyMsMax = Math.max(g.llmStats.latencyMsMax || 0, out.latencyMs);
    if (!g.llmStats.latencies) g.llmStats.latencies = [];
    g.llmStats.latencies.push(out.latencyMs);
    if (g.llmStats.latencies.length > 300) g.llmStats.latencies.shift();
  }

  if (plan && plan.tier) {
    if (!g.llmStats.byTier) g.llmStats.byTier = {};
    g.llmStats.byTier[plan.tier] = (g.llmStats.byTier[plan.tier] || 0) + 1;
  }

  g.llmStats.structuredLevel = out.structuredLevel || llm.currentStructuredMode(agent.llmCfg, ctx.taskModel(request.task, agent.llmCfg));

  if (out.ttftMs != null) {
    g.llmStats.ttftMsTotal = (g.llmStats.ttftMsTotal || 0) + out.ttftMs;
    g.llmStats.ttftCount = (g.llmStats.ttftCount || 0) + 1;
    if (out.ttftMs > (g.llmStats.ttftMsMax || 0)) g.llmStats.ttftMsMax = out.ttftMs;
  }

  const hit = out.usage.promptTokens ? out.usage.cachedTokens / out.usage.promptTokens : 1;
  if (!agent._cacheWarned && g.llmStats.calls > 4 && out.usage.promptTokens > 4000 && hit < 0.25) {
    agent._cacheWarned = true;
    agent.logger?.warn('ai', `${seat}号 本次未命中前缀缓存（${Math.round(hit * 100)}%，${out.usage.cachedTokens}/${out.usage.promptTokens} tokens）——常见于换天后/该角色首次调用/长时间空闲后的第一次，属正常冷启动；本局不再重复提醒`, { task: request.task, seat });
  }

  if (agent.logger) {
    agent.logger.debug('ai', `${seat}号 ${request.task} 模型回复：${(out.content || '').slice(0, 200)}`, {
      seat,
      task: request.task,
      contextTokens: built.tokens,
      trimmed: !!built.trimmed,
      promptTokens: out.usage.promptTokens,
      cachedTokens: out.usage.cachedTokens,
    });
  }
}

module.exports = {
  recordDecisionTelemetry,
};
