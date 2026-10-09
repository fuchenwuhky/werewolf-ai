/**
 * scheduler.js — 进程级 LLM 调度器：每个 API Key 有自己的并发上限，并按实际可用额度自适应
 */
'use strict';

const { abortReason } = require('../../platform/request/scope');
const {
  SLOT_COOLDOWN_MS,
  RAMP_AFTER_OK,
  RAMP_MIN_GAP_MS,
  RATE_LIMIT_COOLDOWN_MS,
  BAD_LIMIT_TTL_MS,
  DEFAULT_MAX_PER_KEY,
  createKeySlot,
  resizeKeyPool,
  updateSchedulerPool,
  applyKeyLimit,
  applyRateLimited,
  applySuccess,
  disableKeySlot,
  findFreeSlot,
} = require('./queue/scheduler-keys');
const {
  PRIORITY,
  AGING_STEP_MS,
  MAX_AGING,
  HISTORY_SIZE,
  calcEffectivePriority,
  takeNextTask,
  recordTaskSettlement,
  formatSchedulerSnapshot,
} = require('./queue/scheduler-queue');

/**
 * LLM 调度器类
 */
class LlmScheduler {
  /**
   * @param {object} [opts] - 配置选项
   * @param {object|null} [opts.logger] - 日志记录器
   * @param {number} [opts.agingStepMs] - 优先级老化步长 (ms)
   * @param {number} [opts.maxAging] - 最大老化等级
   * @param {number|null} [opts.keys] - Key 数量
   * @param {number|null} [opts.channels] - 兼容字段，Key 数量
   * @param {number} [opts.maxPerKey] - 单 Key 最大并发上限
   * @param {boolean} [opts.adaptive] - 是否开启 AIMD 自适应
   */
  constructor({
    logger = null,
    agingStepMs = AGING_STEP_MS,
    maxAging = MAX_AGING,
    keys = null,
    channels = null,
    maxPerKey = DEFAULT_MAX_PER_KEY,
    adaptive = true,
  } = {}) {
    this.logger = logger;
    this.agingStepMs = agingStepMs;
    this.maxAging = maxAging;
    this.maxPerKey = Math.max(1, Math.floor(Number(maxPerKey)) || DEFAULT_MAX_PER_KEY);
    this.adaptive = adaptive !== false;
    this._queue = [];
    this._seq = 0;
    this._keys = [];
    const n = Math.max(1, Math.floor(Number(keys != null ? keys : channels)) || 1);
    this._resize(n, 1);
    this.stats = {
      total: 0, failed: 0, waitMsTotal: 0, waitMsMax: 0, runMsTotal: 0,
      byPriority: {}, bySlot: {}, rateLimited: 0, ramps: 0,
    };
    this._history = [];
  }

  get depth() { return this._queue.length; }
  get busy() { return this._keys.some((k) => k.inFlight > 0); }
  get keyCount() { return this._keys.length; }
  get channels() { return this._keys.reduce((a, k) => a + k.limit, 0); }
  get current() {
    let best = null;
    for (const k of this._keys) {
      for (const t of k.running) if (!best || t.startedAt > best.startedAt) best = t;
    }
    return best;
  }

  /**
   * 创建新的 Key 泳道对象
   * @param {number} index - Key 序号
   * @param {number} limit - 泳道限制
   * @returns {object}
   */
  _newKey(index, limit) {
    return createKeySlot(index, limit, this.maxPerKey);
  }

  /**
   * 重建 Key 池
   * @param {number} n - 目标数量
   * @param {number} perKeyLimit - 初始并发
   * @returns {number}
   */
  _resize(n, perKeyLimit) {
    this._keys = resizeKeyPool(this._keys, n, perKeyLimit, this.maxPerKey);
    return this._keys.length;
  }

  /**
   * 设置 Key 池与每把 Key 的初始泳道数
   * @param {object} opts
   * @returns {number} 池大小
   */
  setPool(opts = {}) {
    return updateSchedulerPool(this, opts);
  }

  /**
   * 兼容旧调用：channels = Key 数
   * @param {number} n - Key 数量
   * @returns {number}
   */
  setChannels(n) { return this.setPool({ keys: n }); }

  /**
   * 主动指定某把 Key 的并发上限
   * @param {number} index - Key 序号
   * @param {number} limit - 并发上限
   * @param {string} [source] - 来源标签
   * @returns {number|null}
   */
  setKeyLimit(index, limit, source = 'manual') {
    const res = applyKeyLimit(this._keys[index], limit, source, this.logger);
    if (res != null) this._pump();
    return res;
  }

  /**
   * 限流反馈：乘性回退
   * @param {number} index - Key 序号
   */
  noteRateLimited(index) {
    applyRateLimited(this._keys[index], this.stats, this.logger);
  }

  /**
   * 成功反馈：加性增长
   * @param {number} index - Key 序号
   */
  noteSuccess(index) {
    if (applySuccess(this._keys[index], this.stats, this.adaptive, this.logger)) {
      this._pump();
    }
  }

  /**
   * 坏 Key 隔离
   * @param {number} index - Key 序号
   * @param {string} reason - 停用原因
   */
  disableSlot(index, reason) {
    disableKeySlot(this._keys[index], reason, this.logger);
  }

  /** 计算任务有效优先级 */
  _effective(task, now) {
    return calcEffectivePriority(task, now, this.maxAging, this.agingStepMs);
  }

  /** 取出当前最高优先级的任务 */
  _take(now) {
    return takeNextTask(this._queue, now, this.maxAging, this.agingStepMs);
  }

  /** 找一把还有空闲泳道且未被隔离的 Key */
  _freeSlot(now) {
    return findFreeSlot(this._keys, now);
  }

  /**
   * 入队并执行
   * @param {Function} fn - 实际执行逻辑
   * @param {object} [opts] - 选项
   * @returns {Promise<any>}
   */
  enqueue(fn, { priority = PRIORITY.decision, label = 'chat', signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortReason(signal)); return; }
      const task = { id: ++this._seq, priority, label, enqueuedAt: Date.now(), fn, resolve, reject };
      if (signal) {
        const abort = () => {
          const index = this._queue.indexOf(task);
          if (index < 0) return;
          this._queue.splice(index, 1);
          task.detach();
          reject(abortReason(signal));
        };
        task.detach = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
      }
      this._queue.push(task);
      this._pump();
      if (this._queue.length > 0) {
        for (const k of this._keys) if (k.inFlight > 0) k.hadBacklog = true;
      }
    });
  }

  /**
   * 调度水泵：喂满空闲泳道
   */
  _pump() {
    for (;;) {
      const now = Date.now();
      const slot = this._freeSlot(now);
      if (slot < 0) return;
      const task = this._take(now);
      if (!task) return;
      task.detach?.();
      const k = this._keys[slot];
      const startedAt = Date.now();
      const waitMs = startedAt - task.enqueuedAt;
      k.inFlight++;
      k.running.push({ label: task.label, priority: task.priority, waitMs, startedAt, slot });
      this.stats.total++;
      this.stats.byPriority[task.priority] = (this.stats.byPriority[task.priority] || 0) + 1;
      this.stats.bySlot[slot] = (this.stats.bySlot[slot] || 0) + 1;
      this.stats.waitMsTotal += waitMs;
      if (waitMs > this.stats.waitMsMax) this.stats.waitMsMax = waitMs;
      if (waitMs > 1000 && this.logger) {
        this.logger.debug('llm', `排队 ${waitMs}ms 后执行：${task.label}（队列积压 ${this._queue.length}）`);
      }
      Promise.resolve()
        .then(() => task.fn(slot))
        .then(
          (v) => { this._settle(task, slot, startedAt, true, null); task.resolve(v); },
          (e) => { this._settle(task, slot, startedAt, false, e); task.reject(e); },
        );
    }
  }

  /**
   * 任务完成收尾
   * @param {object} task - 任务
   * @param {number} slot - Key 槽位
   * @param {number} startedAt - 开始时间戳
   * @param {boolean} ok - 是否成功
   * @param {Error|null} err - 错误对象
   */
  _settle(task, slot, startedAt, ok, err) {
    recordTaskSettlement(this.stats, this._history, task, slot, startedAt, ok, HISTORY_SIZE);
    const k = this._keys[slot];
    if (k) {
      k.inFlight = Math.max(0, k.inFlight - 1);
      const i = k.running.findIndex((t) => t.startedAt === startedAt);
      if (i >= 0) k.running.splice(i, 1);
      if (!ok && err && err.fatal === true) this.disableSlot(slot, err.message || String(err.kind || 'fatal'));
    }
    this._pump();
  }

  /**
   * 生成调度器状态快照
   * @returns {object} 快照信息
   */
  snapshot() {
    return formatSchedulerSnapshot(this);
  }

  /**
   * 等待队列清空且无在途任务
   * @returns {Promise<void>}
   */
  async drain() {
    while (this.busy || this._queue.length) {
      await new Promise((r) => setTimeout(r, 1));
    }
  }
}

/** 进程级单例：全项目共用这一条队列 */
const scheduler = new LlmScheduler();

module.exports = {
  LlmScheduler,
  scheduler,
  PRIORITY,
  AGING_STEP_MS,
  SLOT_COOLDOWN_MS,
  RAMP_AFTER_OK,
  RAMP_MIN_GAP_MS,
  RATE_LIMIT_COOLDOWN_MS,
  BAD_LIMIT_TTL_MS,
  DEFAULT_MAX_PER_KEY,
};
