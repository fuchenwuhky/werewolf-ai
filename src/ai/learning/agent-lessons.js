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
 * 按天序号升序比较两条纪要
 * @param {[number,string]} a 左
 * @param {[number,string]} b 右
 * @returns {number}
 */
function byDay(a, b) {
  return a[0] - b[0];
}

/**
 * 把一天的纪要格式化成一行
 * @param {[number,string]} entry 天序号与纪要文本
 * @returns {string}
 */
function digestLine([day, text]) {
  return `◆ 第${day}天：${text}`;
}

/**
 * 是否为非空字符串经验
 * @param {any} text 待检查值
 * @returns {boolean}
 */
function isNonEmptyLesson(text) {
  return typeof text === 'string' && text.trim().length > 0;
}

/**
 * 英文对局过滤掉英文错误率高的文本；中文对局全部保留
 * @param {string} text 经验文本
 * @param {string} locale 对局语言
 * @returns {boolean}
 */
function isLocaleValidLesson(text, locale) {
  return locale !== 'en-US' || !englishError(text, 50);
}

/**
 * 转成经验池卡片
 * @param {string} text 经验文本
 * @param {string} role 角色
 * @param {number} boardSize 板子人数
 * @returns {{role: string, text: string, boardSize: number}}
 */
function toLessonCard(text, role, boardSize) {
  return { role, text: text.trim(), boardSize };
}

/**
 * 从模型返回的经验文本中筛选最多 3 条并转成卡片
 * @param {Array<any>} parsedLessons 模型返回的 lessons
 * @param {string} role 角色
 * @param {string} locale 对局语言
 * @param {number} boardSize 板子人数
 * @returns {Array<object>}
 */
function selectLessons(parsedLessons, role, locale, boardSize) {
  const lessons = [];
  for (const text of parsedLessons) {
    if (lessons.length >= 3) break;
    if (!isNonEmptyLesson(text)) continue;
    if (!isLocaleValidLesson(text, locale)) continue;
    lessons.push(toLessonCard(text, role, boardSize));
  }
  return lessons;
}

/**
 * 局终复盘提炼经验（供跨局经验池使用）
 * @param {object} agent - 智能体实例
 * @returns {Promise<Array<object>>} 提取的经验卡片列表
 */
async function generateLessons(agent) {
  const g = agent.game;
  const digestLines = [...agent.digests.entries()].sort(byDay).map(digestLine).join('\n');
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
  return selectLessons(parsed.lessons, role, g.contentLocale, g.players.length);
}

module.exports = {
  generateLessons,
};
