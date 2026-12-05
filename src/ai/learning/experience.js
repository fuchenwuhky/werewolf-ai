/**
 * experience.js — 跨局经验池（借鉴清华 Werewolf 框架的 critical mind / AgentVerse experience pool）
 *
 * 每局结束后，让每个 AI 拿"当时的判断与表现"对照"终局真相"复盘，提炼出可复用的经验教训，
 * 按角色持久化到 saves/experiences.json。下一局开局时按角色检索注入 system 提示词——AI 越玩越强。
 *
 * 存储结构：{ version: 1, byRole: { <roleId>: [ { text, createdAt, boardSize } ] } }
 * 每个角色保留最近 MAX_PER_ROLE 条（新经验替换最旧）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_PER_ROLE = 24;
const INJECT_LIMIT = 6; // 开局注入 system 的经验条数

/**
 * 归一化一条经验；非法或空文本返回 null。
 * @param {object} e 原始条目
 * @returns {{role: string, text: string, boardSize: number|null}|null}
 */
function normalizeExperience(e) {
  if (!e || typeof e.role !== 'string' || typeof e.text !== 'string' || !e.text.trim()) return null;
  return { role: e.role, text: e.text.trim().slice(0, 200), boardSize: e.boardSize || null };
}

/**
 * 向角色列表追加去重后的经验；返回是否真的新增。
 * @param {object} data 经验池数据
 * @param {object} entry 归一化后的条目
 * @returns {boolean}
 */
function appendExperience(data, entry) {
  if (!data.byRole[entry.role]) data.byRole[entry.role] = [];
  const list = data.byRole[entry.role];
  for (const existing of list) {
    if (existing.text === entry.text) return false;
  }
  list.push({ text: entry.text, createdAt: Date.now(), boardSize: entry.boardSize });
  return true;
}

class ExperienceStore {
  /** 打开经验池文件；首次或损坏时从空池开始。 */
  constructor(dir, logger = null) {
    this.file = path.join(dir, 'experiences.json');
    this.logger = logger;
    this.data = { version: 1, byRole: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.version === 1 && raw.byRole) this.data = raw;
    } catch (_) { /* 首次或损坏：从空池开始 */ }
  }

  /** 把当前经验池写回磁盘；失败只告警，不影响内存数据。 */
  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1));
    } catch (e) {
      if (this.logger) {
        this.logger.warn('ai', `经验池保存失败：${e.message}`);
      } else {
        // 跨局经验池没有对局上下文，注入的 logger 未必存在，这里是最后兜底（否则错误被静默吞掉）
        // lint-allow: no-console — 仅用于未注入 logger 的独立脚本/测试场景
        console.error('[experience] 保存失败:', e.message);
      }
    }
  }

  /** 追加经验：entries = [{role, text, boardSize?}]；同角色去重（完全相同文本不重复入库） */
  add(entries) {
    let added = 0;
    for (const e of entries || []) {
      const entry = normalizeExperience(e);
      if (!entry) continue;
      if (appendExperience(this.data, entry)) added++;
    }
    // 每角色只保留最近 MAX_PER_ROLE 条
    for (const role of Object.keys(this.data.byRole)) {
      const list = this.data.byRole[role];
      if (list.length > MAX_PER_ROLE) this.data.byRole[role] = list.slice(-MAX_PER_ROLE);
    }
    if (added) this._save();
    return added;
  }

  /** 某角色的经验（最新在前），最多 INJECT_LIMIT 条 */
  forRole(roleId) {
    const list = this.data.byRole[roleId] || [];
    const out = [];
    for (let i = list.length - 1; i >= 0 && out.length < INJECT_LIMIT; i--) {
      out.push(list[i].text);
    }
    return out;
  }

  /** 每个角色当前保存的经验条数 */
  stats() {
    const out = {};
    for (const [role, list] of Object.entries(this.data.byRole)) out[role] = list.length;
    return out;
  }
}

module.exports = { ExperienceStore, MAX_PER_ROLE, INJECT_LIMIT };
