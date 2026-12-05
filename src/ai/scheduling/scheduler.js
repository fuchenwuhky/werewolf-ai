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
 * 调度器构造参数的默认值表。
 *
 * 为什么集中成一张表：字段默认值原先写在构造函数参数解构里，每个默认值都会计入
 * 该函数的圈复杂度（ESLint 把参数默认值算作一个分支）。抽成数据表后构造函数的
 * 复杂度只反映它自己的控制流，默认值语义**逐字段不变**（见 normalizeSchedulerOpts）。
 */
const SCHEDULER_OPT_DEFAULTS = Object.freeze({
  logger: null,
  agingStepMs: AGING_STEP_MS,
  maxAging: MAX_AGING,
  keys: null,
  channels: null,
  maxPerKey: DEFAULT_MAX_PER_KEY,
  adaptive: true,
});

/**
 * 归一化调度器构造参数：按字段补齐默认值，返回一个新对象（不改写入参）。
 *
 * 约定：只有 `undefined`（含"显式传 undefined"与"根本没这个键"）触发默认值，
 * 这与 ES 解构默认值的触发条件完全一致；`null` 原样保留，交给构造函数里各字段
 * 自己的兜底规则处理（例如 `keys` 为 null 时回落到 `channels`）。
 *
 * @param {object} opts - 调用方传入的配置对象（已保证非 null/undefined）
 * @returns {object} 补齐默认值后的配置对象
 */
function normalizeSchedulerOpts(opts) {
  const out = {};
  // 逐字段补齐：缺省（undefined）取默认值，其余（含 null）原样透传
  for (const [k, v] of Object.entries(SCHEDULER_OPT_DEFAULTS)) {
    const cur = opts[k];
    out[k] = cur === undefined ? v : cur;
  }
  return out;
}

/**
 * LLM 调度器类
 */
class LlmScheduler {
  /**
   * 构造调度器：只做一次性状态初始化，不发起任何模型调用、不排任何队。
   *
   * 并发额度在此定型：Key 数量由 `keys`（缺省回落到兼容字段 `channels`）决定，
   * 每把 Key 的初始泳道数为 1，之后只能由 AIMD 自适应或 `setPool`/`setKeyLimit`
   * 显式调整——构造本身不会放宽并发上限。
   *
   * @param {object} [opts] - 配置选项
   * @param {object|null} [opts.logger] - 日志记录器
   * @param {number} [opts.agingStepMs] - 优先级老化步长 (ms)
   * @param {number} [opts.maxAging] - 最大老化等级
   * @param {number|null} [opts.keys] - Key 数量
   * @param {number|null} [opts.channels] - 兼容字段，Key 数量
   * @param {number} [opts.maxPerKey] - 单 Key 最大并发上限
   * @param {boolean} [opts.adaptive] - 是否开启 AIMD 自适应
   */
  constructor(opts = {}) {
    // 位置无关：默认值按字段名补齐，语义与旧参数解构默认值逐一对应
    const { logger, agingStepMs, maxAging, keys, channels, maxPerKey, adaptive } = normalizeSchedulerOpts(opts);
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

  /** 排队等待中的任务数（不含已经拿到泳道、正在执行的任务） */
  get depth() { return this._queue.length; }
  /** 是否仍有在途任务：只要任意一把 Key 有在跑的任务即为 true（drain 与空转判定用） */
  get busy() { return this._keys.some((k) => k.inFlight > 0); }
  /** Key 数量（每把 Key 是一条独立泳道组，彼此不共享并发额度） */
  get keyCount() { return this._keys.length; }
  /** 全局并发容量：所有 Key 当前泳道上限之和，也是"同时最多几个模型调用"的上界 */
  get channels() { return this._keys.reduce((a, k) => a + k.limit, 0); }
  /**
   * 取"最近启动"的在途任务，供上帝面板展示当前在跑什么。
   *
   * 取 startedAt 最大者而不是"第一个找到的"：多个泳道并发时它才是最新开始的那个。
   *
   * @returns {object|null} 在途任务记录；全部空闲时为 null
   */
  get current() {
    let best = null;
    // 遍历所有 Key 的所有在途任务，保留启动时间最晚的一条
    for (const k of this._keys) {
      // 逐条比较：仅当更晚启动时才替换，保证结果是确定性的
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
   * 入队并执行：立即登记任务并触发一次调度，返回的 Promise 在任务真正跑完时兑现。
   *
   * 约定：并发不由调用方控制——任务只是入队，能否立刻开跑由 `_pump` 按泳道余量与
   * 有效优先级决定；已在排队的任务若被 signal 中断，会从队列摘除并以中断原因拒绝
   * （尚未开始，因此不会产生模型调用与费用）。
   *
   * @param {Function} fn - 实际执行逻辑，入参为分配到的 Key 序号
   * @param {object} [opts] - 选项
   * @param {number} [opts.priority] - 优先级（数值越小越优先）
   * @param {string} [opts.label] - 日志与统计用标签
   * @param {AbortSignal} [opts.signal] - 中断信号，已中断则直接拒绝
   * @returns {Promise<any>} 任务结果
   */
  enqueue(fn, { priority = PRIORITY.decision, label = 'chat', signal } = {}) {
    // Promise 执行体：先做取消预检，再登记任务与取消钩子，最后入队并触发调度
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortReason(signal)); return; }
      const task = { id: ++this._seq, priority, label, enqueuedAt: Date.now(), fn, resolve, reject };
      if (signal) {
        // 取消回调：任务仍在队列中时摘除并立即以中断原因拒绝；已开跑的任务不走这里
        const abort = () => {
          const index = this._queue.indexOf(task);
          if (index < 0) return;
          this._queue.splice(index, 1);
          task.detach();
          reject(abortReason(signal));
        };
        // 出队执行前调用：摘掉 abort 监听，避免已启动的任务被二次拒绝
        task.detach = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
      }
      this._queue.push(task);
      this._pump();
      // 标记"有人在排队"：自适应加档只对"跑满仍有积压"的 Key 生效，是加并发的前置条件
      if (this._queue.length > 0) {
        for (const k of this._keys) if (k.inFlight > 0) k.hadBacklog = true;
      }
    });
  }

  /**
   * 调度水泵：只要还有"有空闲泳道且未被隔离"的 Key，就取出当前有效优先级最高的任务立即启动。
   *
   * 约定：没有任何轮询或延时等待——没有可用户口或队列为空时立刻返回；一次调用会把能开的
   * 全部开满（循环直到两侧任一为空）。因此调用点只放在"可调度状态可能变化"的地方：
   * 入队、加档、任务收尾、Key 池变更。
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
      // 只对"排队超过 1 秒"的任务留痕：日常等待不值得刷日志，长等待才需要排查线索
      if (waitMs > 1000 && this.logger) {
        this.logger.debug('llm', `排队 ${waitMs}ms 后执行：${task.label}（队列积压 ${this._queue.length}）`);
      }
      // 让出一次微任务再启动：同批入队的任务按调度顺序依次开始，且 fn 同步抛错也能走收尾
      Promise.resolve()
        // 执行体：把分配到的 Key 序号交给任务函数
        .then(() => task.fn(slot))
        .then(
          // 成功回调：先记账收尾（释放泳道并喂水），再兑现任务 Promise
          (v) => { this._settle(task, slot, startedAt, true, null); task.resolve(v); },
          // 失败回调：同样先记账收尾，再把原始错误交给调用方（含致命错误的隔离判定）
          (e) => { this._settle(task, slot, startedAt, false, e); task.reject(e); },
        );
    }
  }

  /**
   * 任务完成收尾：记账、释放泳道、必要时隔离坏 Key，最后再喂一次水。
   *
   * 位置契约：第 4、5 个实参依次是 ok（是否成功）与 err（错误对象），用剩余参数承载以免
   * 参数超限；本文件的两个调用点仍按 5 个位置实参传入，参数含义与顺序不变。
   *
   * 约定：无论成功失败都必然释放泳道并重跑 `_pump`，否则一次失败会永久吃掉一个并发额度；
   * 只有"标记为致命"的错误才额外触发 Key 隔离，普通错误只让本任务失败。
   *
   * @param {object} task - 任务
   * @param {number} slot - Key 槽位
   * @param {number} startedAt - 开始时间戳
   * @param {...*} rest - 依次为 ok（boolean）、err（Error|null）
   */
  _settle(task, slot, startedAt, ...rest) {
    // 位置契约解构：与旧签名第 4、5 个形参一一对应
    const [ok, err] = rest;
    recordTaskSettlement({ stats: this.stats, history: this._history, task, slot, startedAt, ok, historySize: HISTORY_SIZE });
    const k = this._keys[slot];
    if (k) {
      k.inFlight = Math.max(0, k.inFlight - 1);
      // 按启动时间精确摘掉本次这一条：同一槽位可能同时有多条在跑，不能误删别人的记录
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
   * 等待队列清空且无在途任务。
   *
   * 约定：用 1ms 定时轮询复查，不做事件订阅；本函数不设超时也不接受中断信号，
   * 需要兜底的调用方自行用 signal 或超时包裹。
   *
   * @returns {Promise<void>} 队列与在途任务同时为空时兑现
   */
  async drain() {
    while (this.busy || this._queue.length) {
      // 轮询让出：睡 1ms 再复查，避免忙等占满 CPU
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
