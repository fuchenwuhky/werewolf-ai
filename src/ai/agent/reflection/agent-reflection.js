/**
 * agent-reflection.js — AI 智能体跨天分层记忆维护与局终经验提炼
 *
 * 负责日切边界的反思调度、低信息日事实骨架降级与节流合并、
 * 怀疑度更新、以及终局真相提炼经验沉淀。
 */
'use strict';

const llm = require('../../gateway/llm/llm');
const { PRIORITY } = require('../../scheduling/scheduler');
const { reflectionInstruction } = require('../prompts/prompts');
const ctx = require('../../context/context');
const journal = require('../../context/journal');
const { englishError } = require('../../../engine/render/output-language');
const { renderEvent } = require('../../../engine/render/render');
const { withSignal, abortReason } = require('../../../platform/request/scope');
const { accountingFor } = require('../../accounting/request-ledger');
const { extractJson } = require('../runtime/agent-json');

const DIGEST_MAX_CHARS = 700;
/** 纪要生成时忽略的事件类型（与上下文组装保持一致的噪音口径） */
const DIGEST_SKIP_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'ai_status']);

/**
 * 判断当前智能体是否仍可进行活跃反思
 * @param {object} agent - 智能体实例
 * @returns {boolean}
 */
function isReflectionActive(agent) {
  const g = agent.game;
  return !!g && !g.finished && !g.forceEnded && !g.abortSignal?.aborted && agent.player.alive && !agent.player.isHuman;
}

/**
 * 纪要总数封顶：超出的最旧纪要丢弃
 * @param {object} agent - 智能体实例
 */
function pruneDigests(agent) {
  const keys = [...agent.digests.keys()].sort((a, b) => a - b);
  while (keys.length > agent.digestKeep) {
    agent.digests.delete(keys.shift());
  }
}

/**
 * 从 DecisionJournal 查找已记录的决策快照
 * @param {object} agent - 智能体实例
 * @param {string} key - 日志键
 * @param {string} promptHash - 提示词哈希
 * @param {string} [compatibility] - 合同哈希
 * @returns {object|null}
 */
function journalRead(agent, key, promptHash, compatibility = journal.contractOf(agent.game, promptHash)) {
  if (!agent.journal) return null;
  const e = agent.journal.lookup(agent.game.id, key, promptHash, compatibility);
  if (!e) return null;
  const g = agent.game;
  g.llmStats.journalHits = (g.llmStats.journalHits || 0) + 1;
  const u = e.usage || {};
  if (agent._historyUsages) agent._historyUsages.push(u);
  g.llmStats.journalSavedTokens = (g.llmStats.journalSavedTokens || 0) + (u.promptTokens || 0) + (u.completionTokens || 0);
  return e;
}

/**
 * 向 DecisionJournal 写入决策快照
 * @param {object} agent - 智能体实例
 * @param {string} key - 日志键
 * @param {object} payload - 响应载荷
 * @param {object} usage - Token 用量
 * @param {string} promptHash - 提示词哈希
 * @param {object} meta - 元数据
 */
function journalWrite(agent, key, payload, usage, promptHash, meta) {
  if (!agent.journal) return;
  if (agent._historyUsages) agent._historyUsages.push(usage);
  return agent.journal.record(agent.game.id, key, {
    payload,
    usage,
    promptHash,
    meta,
    compatibility: meta?.compatibility || journal.contractOf(agent.game, promptHash),
  });
}

/**
 * 原子性接受单日反思结果
 * @param {object} agent - 智能体实例
 * @param {number} day - 目标天数
 * @param {object} result - 反思结果
 * @param {boolean} storeDigest - 是否持久化进 L1 纪要表
 * @returns {string|null} 纪要文本
 */
function acceptReflection(agent, day, result, storeDigest) {
  if (!isReflectionActive(agent)) return null;
  const { text, days, suspicion, journalResult, light } = result;
  if (journalResult) {
    const { key, promptHash, hit, output } = journalResult;
    if (!hit) journalWrite(agent, key, { content: output.content }, output.usage, promptHash, { task: `第${day}天反思`, seat: agent.player.seat });
    if (agent.journal?.commit) agent.journal.commit(agent.game.id, key);
  }
  if (light && !agent._lightDays.includes(day)) agent._lightDays.push(day);
  if (days) {
    agent._lightDays = agent._lightDays.filter(d => !days.includes(d));
    for (const d of days) if (d !== day) agent.digests.delete(d);
  }
  if (suspicion) Object.assign(agent.suspicion, suspicion);
  if (storeDigest) {
    agent.digests.set(day, text);
    pruneDigests(agent);
  }
  if (journalResult) {
    if (!journalResult.hit) {
      agent.compressions++;
      if (agent.game.llmStats) agent.game.llmStats.compressions = (agent.game.llmStats.compressions || 0) + 1;
    }
    agent.logger?.info('ai', `${agent.player.seat}号 第${days.join('~')}天纪要生成完成（${text.length}字，怀疑度 ${Object.keys(agent.suspicion).length} 人）`);
  }
  return text;
}
/**
 * 解析反思回复并提取纪要文本与怀疑度评分
 * @param {string} content - 模型原始回复
 * @param {object} g - 对局实例
 * @param {number} seat - 自身座位号
 * @returns {{text: string, suspicion: object}}
 */
function parseReflectionOutput(content, g, seat) {
  let text = (content || '').trim();
  const suspicion = {};
  if (g.contentLocale === 'en-US') {
    const memo = extractJson(text);
    const languageError = englishError(memo?.summary, 200);
    if (languageError) throw new Error(languageError);
  }
  try {
    const parsed = extractJson(text);
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      text = parsed.summary.trim();
      if (parsed.suspicion && typeof parsed.suspicion === 'object') {
        for (const [k, v] of Object.entries(parsed.suspicion)) {
          const s = parseInt(k, 10);
          const n = Number(v);
          if (Number.isInteger(s) && g.player(s) && s !== seat && Number.isFinite(n)) {
            suspicion[s] = Math.max(-100, Math.min(100, Math.round(n)));
          }
        }
      }
    }
  } catch (_) { /* 保持原纯文本处理 */ }
  if (g.contentLocale !== 'en-US' && text.length > DIGEST_MAX_CHARS) text = text.slice(0, DIGEST_MAX_CHARS) + '…';
  if (!text) throw new Error('empty digest');
  return { text, suspicion };
}

/**
 * 执行单日反思流程（含节流与合并）
 * @param {object} agent - 智能体实例
 * @param {number} day - 天数
 * @param {boolean} storeDigest - 是否存储纪要
 * @returns {Promise<string|null>}
 */
async function reflectDay(agent, day, storeDigest = false) {
  if (!isReflectionActive(agent)) return null;
  const g = agent.game;
  const ledger = ctx.aggregate(g, agent.player);
  const evsOf = (d) => (ledger.byDay.get(d) || []).filter((e) => !DIGEST_SKIP_TYPES.has(e.type));
  if (evsOf(day).length < agent.digestMinEvents) {
    agent.logger?.debug('ai', `${agent.player.seat}号 第${day}天信息量不足（${evsOf(day).length}<${agent.digestMinEvents}），用事实骨架代替，省一次 LLM 调用`);
    return acceptReflection(agent, day, { text: ctx.skeletonDigest(g, ledger, day), light: true }, storeDigest);
  }

  const days = [...agent._lightDays.filter((d) => d >= 1 && d < day), day];
  try {
    const eventsText = days
      .map((d) => evsOf(d).map((e) => (days.length > 1 ? `◆ 第${d}天：` : '') + renderEvent(g, e)).filter(Boolean).join('\n'))
      .filter(Boolean).join('\n') || '（这些天没有你可见的事件）';
    const promptText = reflectionInstruction(g, agent.player, day, eventsText, days);
    const rkey = journal.keyOf({ gameId: g.id, day, phase: 'reflect', seq: 0, seat: agent.player.seat, task: 'reflect', contentLocale: g.contentLocale });
    const rph = journal.sha1(promptText);
    let content, output;
    const rhit = journalRead(agent, rkey, rph);
    if (rhit) {
      content = (rhit.payload && rhit.payload.content) || '';
    } else {
      output = await withSignal(llm.chatCompletion(agent.llmCfg,
        [{ role: 'user', content: promptText }],
        {
          logger: agent.logger,
          effort: agent.llmCfg.fastEffort || 'low',
          maxTokens: 2000,
          hardCap: 2000, timeoutMs: 30000, deadlineAt: Date.now() + 30000, retries: 1,
          signal: g.abortSignal,
          accounting: accountingFor(g, agent.llmCfg, agent.requestLedgerStore, 'reflection'),
          priority: PRIORITY.reflection,
          meta: { label: `${agent.player.seat}号`, task: `第${day}天反思`, seat: agent.player.seat },
        }), g.abortSignal);
      content = output.content;
    }
    if (!isReflectionActive(agent)) return null;
    const { text, suspicion } = parseReflectionOutput(content, g, agent.player.seat);
    return acceptReflection(agent, day, {
      text, days, suspicion,
      journalResult: { key: rkey, promptHash: rph, hit: rhit, output },
    }, storeDigest);
  } catch (err) {
    if (!isReflectionActive(agent)) return null;
    if (err.fatal || err.code === 'LLM_LEDGER_UNAVAILABLE') {
      g.pause({ kind: err.kind || 'storage', code: err.code, message: err.message });
      throw err;
    }
    if (err.code === 'LLM_GAME_CALL_LIMIT') throw err;
    agent.logger?.warn('ai', `${agent.player.seat}号 第${day}天反思失败，降级为事实骨架：${err.message}`);
    return acceptReflection(agent, day, { text: ctx.skeletonDigest(g, ledger, day) }, storeDigest);
  }
}

/**
 * 安排指定天的异步反思
 * @param {object} agent - 智能体实例
 * @param {number} day - 天数
 * @returns {Promise<string>|null}
 */
function scheduleReflection(agent, day) {
  if (!isReflectionActive(agent) || day < 1) return null;
  if (agent.digests.has(day)) return null;
  if (agent._reflecting.has(day)) return agent._reflecting.get(day);
  const p = reflectDay(agent, day, true)
    .then((text) => {
      agent._reflecting.delete(day);
      return text;
    })
    .catch(error => {
      agent._reflecting.delete(day);
      if (error.fatal) throw error;
      return agent.digests.get(day);
    });
  agent._reflecting.set(day, p);
  return p;
}

/**
 * 补齐待进入上下文的旧日纪要
 * @param {object} agent - 智能体实例
 * @param {AbortSignal} [signal] - 中断信号
 */
async function ensureDigests(agent, signal) {
  if (!agent.player.alive || agent.player.isHuman || agent.game.finished) return;
  const today = agent.game.day || 0;
  const keep = agent.digestKeep;
  const oldest = Math.max(1, today - 1 - keep);
  for (let d = oldest; d <= today - 2; d++) {
    if (signal?.aborted) throw abortReason(signal);
    if (agent.digests.has(d)) continue;
    if (agent._reflecting.has(d)) { await agent._reflecting.get(d); continue; }
    const p = scheduleReflection(agent, d);
    if (p) await p;
  }
}

module.exports = {
  DIGEST_MAX_CHARS,
  DIGEST_SKIP_TYPES,
  isReflectionActive,
  pruneDigests,
  journalRead,
  journalWrite,
  acceptReflection,
  reflectDay,
  scheduleReflection,
  ensureDigests,
};
