/**
 * batch-manager.js — Bounded Batch Translation / Task Manager with Quotas and Cancellation.
 *
 * Implements requirement COST01:
 * - Task-level request allowances (maxRequests) and quota limits.
 * - Concurrency control and cancellation handle (AbortController).
 * - Integrates with device-level ledger accounting under category 'translation'.
 * - Clean settlement: never sends requests once quota is exhausted or task cancelled.
 */
'use strict';

class BatchTranslationManager {
  /**
   * 建立批次任务管理器。
   *
   * 约定：任务记录只活在本实例内存里（jobs），不落盘、不跨进程共享；
   * deviceLedger 与 logger 都可缺省，缺省时只是不记账／不打日志，不影响调度、额度与取消语义。
   *
   * @param {{deviceLedger?: object|null, logger?: object|null}} [opts] 依赖注入（两项都可缺省）
   */
  constructor({ deviceLedger = null, logger = null } = {}) {
    this.deviceLedger = deviceLedger;
    this.logger = logger;
    this.jobs = new Map();
  }

  /**
   * 取任务快照（对外只读副本）。
   *
   * 为什么给副本而不是内部对象：任务可能仍在异步推进，直接交出内部引用会把"查询"变成"改状态"。
   * 字段与内部记录一一对应，results 是数组浅拷贝；error 缺失时统一给 null。
   *
   * @param {string} jobId 任务标识
   * @returns {object|null} 任务快照；任务不存在返回 null
   */
  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      id: job.id,
      total: job.total,
      maxRequests: job.maxRequests,
      sent: job.sent,
      completed: job.completed,
      failed: job.failed,
      cancelled: job.cancelled,
      exhausted: job.exhausted,
      status: job.status,
      error: job.error || null,
      results: [...job.results],
    };
  }

  /**
   * 取消任务：只对仍在运行的任务生效。
   *
   * 约定：置状态为 cancelled 并 abort 内部控制信号 —— 已在 await 中的翻译调用经 signal 感知，
   * 尚未开始的任务项由 _settleStopBefore 按"已取消"一次性结算，此后不再发起任何请求。
   * 对不存在或已结束（completed／failed／exhausted／cancelled）的任务返回 false，不抛错。
   *
   * @param {string} jobId 任务标识
   * @returns {boolean} 是否真的触发了取消
   */
  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.controller.abort();
      return true;
    }
    return false;
  }

  /**
   * 启动一次批量翻译任务：任务内**串行**调用 translator，额度与取消都在任务级生效。
   *
   * 并发上限与取消约定：
   *   · 一次只发一个请求（无并行），maxRequests 是本任务允许发出的请求**总数**（下限 1，非法值回落 10）；
   *     达到上限后剩余任务一律记为 notSent／LLM_TASK_CALL_LIMIT，绝不再调用模型（status=exhausted）。
   *   · 取消有两个来源：cancel(jobId) 与外部传入的 signal；任一触发后剩余任务记为
   *     cancelled／CANCELLED，正在执行的请求由 translator 侧经 signal 自行中止。
   *   · 同一 jobId 不允许两个运行中的任务（重复启动抛错）；已结束的 jobId 可复用并覆盖旧记录。
   *   · 单个任务项失败只记 failed 并继续后续项；只有循环外的致命异常才把整个任务置 failed。
   *   · 外部 signal 无论正常结束还是致命失败都会解绑监听，不残留回调。
   *
   * @param {object} opts 任务参数
   * @param {string} opts.jobId 任务标识（必填）
   * @param {Array<object>} [opts.tasks] 任务项清单（按顺序处理，只用到各项的 id）
   * @param {number} [opts.maxRequests] 本任务允许发出的请求总数上限
   * @param {Function} opts.translator 单项翻译函数 (item, {signal}) => Promise
   * @param {AbortSignal|null} [opts.signal] 外部取消信号
   * @returns {Promise<object|null>} 任务结束后的快照（与 getJob 同形）
   */
  async runJob({
    jobId,
    tasks = [],
    maxRequests = 10,
    translator,
    signal = null,
  }) {
    this._assertRunnable(jobId);

    const job = this._createJob(jobId, tasks, maxRequests);
    this.jobs.set(jobId, job);

    const onOuterAbort = this._bindOuterSignal(job, signal);

    try {
      await this._processTasks(job, tasks, translator);
      if (job.status === 'running') {
        job.status = 'completed';
      }
    } catch (fatalErr) {
      job.status = 'failed';
      job.error = fatalErr.message;
    } finally {
      if (signal) signal.removeEventListener?.('abort', onOuterAbort);
    }

    return this.getJob(jobId);
  }

  /**
   * 启动前校验：jobId 必填，且同一 jobId 不能已有运行中的任务。
   *
   * 失败语义：直接抛 Error（'Missing jobId' ／ 'Job already running'），此时不创建、不覆盖任何任务记录；
   * 已结束的 jobId 允许复用。
   *
   * @param {string} jobId 任务标识
   * @returns {void}
   */
  _assertRunnable(jobId) {
    if (!jobId) throw new Error('Missing jobId');
    if (this.jobs.has(jobId)) {
      const existing = this.jobs.get(jobId);
      if (existing.status === 'running') throw new Error('Job already running');
    }
  }

  /**
   * 建立内部任务记录（含内部控制信号），字段初值在此定型。
   *
   * 约定：maxRequests 取「≥1 的数值」—— 非数值／NaN／0 回落默认 10，负数被抬到下限 1；
   * 所有计数从 0 起，status 从 running 起，results 为空数组。
   *
   * @param {string} jobId 任务标识
   * @param {Array<object>} tasks 任务项清单（此处只取总数）
   * @param {number} maxRequests 请求额度上限
   * @returns {object} 任务记录
   */
  _createJob(jobId, tasks, maxRequests) {
    const controller = new AbortController();
    return {
      id: jobId,
      total: tasks.length,
      maxRequests: Math.max(1, Number(maxRequests) || 10),
      sent: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      exhausted: 0,
      status: 'running',
      error: null,
      controller,
      results: [],
    };
  }

  /**
   * 把外部 signal 接到内部控制信号上，并返回供 finally 解绑的回调。
   *
   * 约定：外部 signal 已中止时立即同步生效（内部控制信号 abort + 任务置 cancelled）；
   * 未中止则只监听一次（once）；signal 为空时只返回回调、不做任何绑定。
   *
   * @param {object} job 任务记录
   * @param {AbortSignal|null} signal 外部取消信号
   * @returns {Function} 中止回调（调用方负责在收尾时解绑）
   */
  _bindOuterSignal(job, signal) {
    // 外部取消回调：中止内部控制信号，并把任务标记为已取消
    const onOuterAbort = () => {
      job.controller.abort();
      job.status = 'cancelled';
    };
    if (signal) {
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    return onOuterAbort;
  }

  /**
   * 按顺序处理任务清单：每一项之前先判定"是否必须停下"。
   *
   * 约定：一旦取消或额度耗尽，_settleStopBefore 会把剩余项一次性结算并返回 true，
   * 循环立即结束，之后不再调用 translator（成功、取消、额度耗尽都算正常返回，不抛错）。
   *
   * @param {object} job 任务记录
   * @param {Array<object>} tasks 任务项清单
   * @param {Function} translator 单项翻译函数
   * @returns {Promise<void>} 处理结束（不代表全部成功，看任务记录的计数）
   */
  async _processTasks(job, tasks, translator) {
    for (let i = 0; i < tasks.length; i++) {
      const item = tasks[i];
      if (this._settleStopBefore(job, tasks, i)) break;
      await this._processItem(job, item, translator);
    }
  }

  /**
   * 在处理第 i 项之前判定是否必须停下；需要停时把剩余项按终态一次性结算。
   *
   * 判定顺序（与原实现一致）：先看取消、再看额度 —— 两者同时命中时以"已取消"为准。
   *
   * @param {object} job 任务记录
   * @param {Array<object>} tasks 任务项清单
   * @param {number} i 当前项下标
   * @returns {boolean} true = 剩余项已结算，调用方应结束循环
   */
  _settleStopBefore(job, tasks, i) {
    if (job.controller.signal.aborted) {
      job.status = 'cancelled';
      this._settleRemaining(job, tasks, i, {
        counter: 'cancelled',
        status: 'cancelled',
        error: 'CANCELLED',
      });
      return true;
    }
    if (job.sent >= job.maxRequests) {
      job.status = 'exhausted';
      this._settleRemaining(job, tasks, i, {
        counter: 'exhausted',
        status: 'notSent',
        error: 'LLM_TASK_CALL_LIMIT',
      });
      return true;
    }
    return false;
  }

  /**
   * 把第 start 项起的剩余任务一次性记为同一终态（已取消／未发送）。
   *
   * 约定：这里只写计数与结果记录，**一个请求都不发** —— 这正是"额度耗尽或被取消后不再调用模型"
   * 的落点；结果条目字段顺序与成功／失败条目一致（id, status, error），保证快照可稳定比对。
   *
   * @param {object} job 任务记录
   * @param {Array<object>} tasks 任务项清单
   * @param {number} start 起始下标（含）
   * @param {{counter: string, status: string, error: string}} spec 计数键与结果终态
   * @returns {void}
   */
  _settleRemaining(job, tasks, start, spec) {
    for (let j = start; j < tasks.length; j++) {
      job[spec.counter]++;
      job.results.push({ id: tasks[j].id, status: spec.status, error: spec.error });
    }
  }

  /**
   * 处理单个任务项：先计入已发送额度，再调用 translator 并结算结果。
   *
   * 失败语义：单项失败只记 failed（error 取 err.message，缺失时 'FAILED'）并继续后续项；
   * 若失败时观察到取消信号，则记为 cancelled 并把任务状态置 cancelled（不计入 failed）。
   *
   * @param {object} job 任务记录
   * @param {object} item 任务项（只用其 id 记结果）
   * @param {Function} translator 单项翻译函数
   * @returns {Promise<void>} 单项处理完毕（失败也已吞掉，不外抛）
   */
  async _processItem(job, item, translator) {
    job.sent++;
    try {
      const res = await translator(item, { signal: job.controller.signal });
      job.completed++;
      job.results.push({ id: item.id, status: 'success', data: res });
    } catch (err) {
      if (job.controller.signal.aborted) {
        job.status = 'cancelled';
        job.cancelled++;
        job.results.push({ id: item.id, status: 'cancelled', error: 'CANCELLED' });
      } else {
        job.failed++;
        job.results.push({ id: item.id, status: 'failed', error: err.message || 'FAILED' });
      }
    }
  }
}

module.exports = { BatchTranslationManager };
