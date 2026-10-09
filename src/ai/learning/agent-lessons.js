/**
 * agent-lessons.js — 智能体局终经验提炼与跨局教训沉淀
 *
 * 在对局结束时，比对智能体全天的 L1 反思纪要与终局上帝视角真相，
 * 提炼跨局经验卡片存入经验池。
 */
'use strict';

const llm = require('../gateway/llm/llm');
const { PRIORITY } = require('../scheduling/scheduler');
const { lessonInstruction } = require('../agent/prompts/prompts');
const journal = require('../context/journal');
const { englishError } = require('../../engine/render/output-language');
const { accountingFor } = require('../accounting/request-ledger');
const { extractJson } = require('../agent/runtime/agent-json');
const { journalRead, journalWrite } = require('../agent/reflection/agent-reflection');

/**
 * 局终复盘提炼经验（供跨局经验池使用）
 * @param {object} agent - 智能体实例
 * @returns {Promise<Array<object>>} 提取的经验卡片列表
 */
async function generateLessons(agent) {
  const g = agent.game;
  const digestLines = [...agent.digests.entries()].sort((a, b) => a[0] - b[0])
    .map(([d, t]) => `◆ 第${d}天：${t}`).join('\n');
  const promptText = lessonInstruction(g, agent.player, digestLines);
  const key = journal.keyOf({ gameId: g.id, day: g.day, phase: 'lessons', seq: 0, seat: agent.player.seat, task: 'lessons', contentLocale: g.contentLocale });
  const ph = journal.sha1(promptText);
  let content;
  const hit = journalRead(agent, key, ph);
  if (hit) {
    content = (hit.payload && hit.payload.content) || '';
  } else {
    const out = await llm.chatCompletion(agent.llmCfg,
      [{ role: 'user', content: promptText }],
      {
        logger: agent.logger,
        effort: agent.llmCfg.fastEffort || 'low',
        maxTokens: 2000,
        hardCap: 2000,
        timeoutMs: 30000,
        deadlineAt: Date.now() + 30000,
        retries: 1,
        accounting: accountingFor(g, agent.llmCfg, agent.requestLedgerStore, 'lesson'),
        priority: PRIORITY.lesson,
        meta: { label: `${agent.player.seat}号`, task: '局终复盘', seat: agent.player.seat },
      });
    content = out.content;
    journalWrite(agent, key, { content }, out.usage, ph, { task: '局终复盘', seat: agent.player.seat });
  }
  const parsed = extractJson(content || '');
  if (!parsed || !Array.isArray(parsed.lessons)) return [];
  if (agent.journal?.commit) agent.journal.commit(g.id, key);
  const role = agent.player.role;
  return parsed.lessons
    .filter((t) => typeof t === 'string' && t.trim())
    .filter((text) => g.contentLocale !== 'en-US' || !englishError(text, 50))
    .slice(0, 3)
    .map((text) => ({ role, text: text.trim(), boardSize: g.players.length }));
}

module.exports = {
  generateLessons,
};
