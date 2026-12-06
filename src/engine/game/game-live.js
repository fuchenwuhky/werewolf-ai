/**
 * game-live.js — 对局多通道实时流式直播文本缓冲管理
 *
 * 负责跟踪各 AI 座位在生成决策时的中间打字增量与思考状态。
 * 该数据为瞬时视图，不入对局永久事件流，防止存档与上下文膨胀。
 */
'use strict';

/**
 * 开启单路流式直播缓冲
 * @param {Map<string, object>} lives - 当前活跃的直播字典
 * @param {object} info - 直播任务元数据
 * @param {boolean} finishedOrEnded - 对局是否已结束
 * @returns {object|null} 直播条目或 null
 */
function beginLiveEntry(lives, info = {}, finishedOrEnded = false) {
  if (finishedOrEnded) return null;
  const key = info.seat != null ? `s${info.seat}` : 'game';
  const entry = {
    key,
    seat: info.seat,
    task: info.task,
    public: !!info.public,
    text: '',
    reasoning: '',
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  lives.set(key, entry);
  return entry;
}

/**
 * 增量更新直播内容
 * @param {Map<string, object>} lives - 直播字典
 * @param {object|null} currentLive - 当前默认直播条目
 * @param {object} a - 目标条目或 delta
 * @param {object} [b] - delta（当指定条目时）
 */
function updateLiveEntry(lives, currentLive, a, b) {
  const entry = b === undefined ? currentLive : a;
  const delta = b === undefined ? a : b;
  if (!entry || !delta || lives.get(entry.key) !== entry) return;
  if (delta.content) entry.text += delta.content;
  if (delta.reasoning) entry.reasoning += delta.reasoning;
  entry.updatedAt = Date.now();
}

/**
 * 设置直播状态与思考尝试次数
 * @param {Map<string, object>} lives - 直播字典
 * @param {object} entry - 目标直播条目
 * @param {object} info - 状态信息
 */
function setLiveEntryStatus(lives, entry, info = {}) {
  if (!entry || lives.get(entry.key) !== entry) return;
  entry.status = ['queued', 'thinking', 'retrying'].includes(info.status) ? info.status : 'thinking';
  entry.attempt = Math.max(1, Number(info.attempt) || 1);
  entry.text = '';
  entry.reasoning = '';
  entry.updatedAt = Math.max(Date.now(), entry.updatedAt + 1);
}

/**
 * 结束单路直播并清空缓冲
 * @param {Map<string, object>} lives - 直播字典
 * @param {object|null} currentLive - 当前默认直播条目
 * @param {object} [entry] - 结束的条目（缺省为当前默认）
 * @returns {object|null} 结束后的最新激活条目
 */
function endLiveEntry(lives, currentLive, entry) {
  const e = entry === undefined ? currentLive : entry;
  if (!e || !e.key || lives.get(e.key) !== e) return currentLive;
  lives.delete(e.key);
  if (currentLive === e) {
  // 取最近开始的那条（startedAt 降序的第一个）；没有活跃条目则返回 null
    return [...lives.values()].sort((x, y) => y.startedAt - x.startedAt)[0] || null;
  }
  return currentLive;
}

/**
 * 获取指定视角可见的当前活跃直播
 * @param {Map<string, object>} lives - 直播字典
 * @param {string|number} viewer - 观察者座位号或 'god'
 * @returns {object|null}
 */
function getLiveForViewer(lives, viewer) {
  const all = [...lives.values()];
  if (!all.length) return null;
  // 可见性：上帝视角看全部；本人看自己座位；public 的看所有人
  const visible = all.filter((l) => viewer === 'god' || l.seat === Number(viewer) || l.public);
  if (!visible.length) return null;
  // 取其中 updatedAt 最新的一条（最近有增量的那条）
  const l = visible.reduce((best, x) => (x.updatedAt > best.updatedAt ? x : best));
  if (viewer === 'god') return l;
  return {
    seat: l.seat,
    task: l.task,
    public: l.public,
    text: l.text,
    startedAt: l.startedAt,
    updatedAt: l.updatedAt,
    status: l.status,
    attempt: l.attempt,
  };
}

module.exports = {
  beginLiveEntry,
  updateLiveEntry,
  setLiveEntryStatus,
  endLiveEntry,
  getLiveForViewer,
};
