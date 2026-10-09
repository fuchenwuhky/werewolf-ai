/**
 * scheduler-queue.js — LLM 调度器队列优先级、防饿死老化与执行历史统计
 *
 * 负责任务优先级动态计算、老化防饿死逻辑、最优出队选择、
 * 运行耗时统计与历史快照生成。
 */
'use strict';

/** 优先级：数值越小越优先 */
const PRIORITY = {
  decision: 0,   // 玩家可见决策（发言/投票/技能/夜间行动）
  reflection: 1, // 每日反思纪要（L1 记忆维护）
  lesson: 2,     // 局终复盘（跨局经验池）
  prefetch: 3,   // 预取（保留位）
};

/** 每等待 AGING_STEP_MS 提升一级有效优先级（防低优先级饿死） */
const AGING_STEP_MS = 30000;
const MAX_AGING = 2;
const HISTORY_SIZE = 50;

/**
 * 计算任务在指定时间的有效优先级（基础优先级 - 老化级数）
 * @param {object} task - 队列任务
 * @param {number} now - 当前时间戳
 * @param {number} maxAging - 最大允许老化等级
 * @param {number} agingStepMs - 单级老化时长 (ms)
 * @returns {number} 有效优先级数值（越小越优先）
 */
function calcEffectivePriority(task, now, maxAging = MAX_AGING, agingStepMs = AGING_STEP_MS) {
  const aging = Math.min(maxAging, Math.floor((now - task.enqueuedAt) / agingStepMs));
  return task.priority - aging;
}

/**
 * 从就绪队列中取出有效优先级最高、同级先到先服务的任务
 * @param {Array<object>} queue - 任务队列
 * @param {number} now - 当前时间戳
 * @param {number} maxAging - 最大允许老化等级
 * @param {number} agingStepMs - 单级老化时长 (ms)
 * @returns {object|null} 弹出的任务对象或 null
 */
function takeNextTask(queue, now, maxAging = MAX_AGING, agingStepMs = AGING_STEP_MS) {
  if (!queue.length) return null;
  let best = 0;
  for (let i = 1; i < queue.length; i++) {
    const cand = calcEffectivePriority(queue[i], now, maxAging, agingStepMs);
    const cur = calcEffectivePriority(queue[best], now, maxAging, agingStepMs);
    if (cand < cur || (cand === cur && queue[i].id < queue[best].id)) {
      best = i;
    }
  }
  return queue.splice(best, 1)[0];
}

/**
 * 记录任务执行完成时的统计与历史记录
 * @param {object} stats - 统计汇总对象
 * @param {Array<object>} history - 最近运行历史队列
 * @param {object} task - 执行的任务
 * @param {number} slot - 占用的槽位
 * @param {number} startedAt - 任务启动时间戳
 * @param {boolean} ok - 是否执行成功
 * @param {number} historySize - 最大保留历史条数
 */
function recordTaskSettlement(stats, history, task, slot, startedAt, ok, historySize = HISTORY_SIZE) {
  const runMs = Date.now() - startedAt;
  stats.runMsTotal += runMs;
  if (!ok) stats.failed++;
  history.push({
    label: task.label,
    priority: task.priority,
    waitMs: startedAt - task.enqueuedAt,
    runMs,
    ok,
    slot,
  });
  if (history.length > historySize) {
    history.splice(0, history.length - historySize);
  }
}

/**
 * 格式化调度器状态快照（供上帝面板与空转检测使用）
 * @param {object} s - 调度器实例
 * @returns {object} 快照对象
 */
function formatSchedulerSnapshot(s) {
  const cur = s.current;
  return {
    depth: s.depth,
    busy: s.busy,
    current: cur ? { label: cur.label, priority: cur.priority } : null,
    total: s.stats.total,
    failed: s.stats.failed,
    avgWaitMs: s.stats.total ? Math.round(s.stats.waitMsTotal / s.stats.total) : 0,
    maxWaitMs: s.stats.waitMsMax,
    avgRunMs: s.stats.total ? Math.round(s.stats.runMsTotal / s.stats.total) : 0,
    byPriority: { ...s.stats.byPriority },
    recent: s._history.slice(-10),
    channels: s.channels,
    keys: s._keys.length,
    maxPerKey: s.maxPerKey,
    adaptive: s.adaptive,
    bySlot: { ...s.stats.bySlot },
    rateLimited: s.stats.rateLimited,
    ramps: s.stats.ramps,
    slots: s._keys.map((k) => ({
      slot: k.index,
      limit: k.limit,
      inFlight: k.inFlight,
      busy: k.inFlight > 0,
      disabled: k.disabledUntil > Date.now(),
      lastError: k.lastError,
      rateLimited: k.rateLimited,
    })),
  };
}

module.exports = {
  PRIORITY,
  AGING_STEP_MS,
  MAX_AGING,
  HISTORY_SIZE,
  calcEffectivePriority,
  takeNextTask,
  recordTaskSettlement,
  formatSchedulerSnapshot,
};
