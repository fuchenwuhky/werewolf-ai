/**
 * @file 请求作用域：把"外部取消信号"与"绝对截止时间"合成一个可传递的中止信号。
 *
 * 语义要点（改动前请先读这里）：
 *   · **不只比对时钟**：排队、响应体读取、退避等待都必须能被立即取消，不能只在发起前查一次时间；
 *   · **绝对截止时间**：`deadlineAt` 是绝对毫秒时刻，不是"还剩多久"，因此不受调用链耗时影响；
 *   · **定时器只是加速器**：定时器可能因同步工作被延迟触发，所以**接受结果之前还要再核对一次真实时间**
 *     （见 `check()`），不能只信任定时器；
 *   · **取消原因要可区分**：超时给 `LLM_DEADLINE`（`timedOut`），外部中止给 `AbortError`（`aborted`），
 *     调用方据此决定是否重试；原生的英文 `DOMException` 会被换成统一语义，但不改写调用方传入的原始错误。
 */
'use strict';

/**
 * 构造"等待超时"错误。
 *
 * @returns {Error} 带 `code: 'LLM_DEADLINE'`／`timedOut`／`retryable: false` 的错误
 */
function deadlineError() {
  const error = new Error('本次 AI 决策等待超时，已停止请求');
  error.code = 'LLM_DEADLINE'; error.timedOut = true; error.retryable = false;
  return error;
}

/**
 * 把"中止原因"统一成带明确语义的错误对象。
 *
 * 调用方传入的原因若是真实错误（且不是 `AbortError`）则原样透传——不吞掉上游的真实失败原因；
 * 否则（含原生 `AbortController` 的英文 `DOMException`）返回统一的 `AbortError` 语义。
 *
 * @param {AbortSignal} [signal] 中止信号
 * @returns {Error} 带 `aborted: true` 的 `AbortError`，或上游原始错误
 */
function abortReason(signal) {
  if (signal?.reason instanceof Error && signal.reason.name !== 'AbortError') return signal.reason;
  // 原生 AbortController 的默认 reason 是英文 DOMException；统一取消语义，不改写原始对象。
  const error = new Error('请求已中止'); error.name = 'AbortError'; error.aborted = true;
  return error;
}

/**
 * 让一个 Promise 可被中止：中止时立即 reject，并且**一定移除监听器**（不泄漏）。
 *
 * 与"只检查一次时间"不同：排队、响应体读取、退避期间中止都会立刻生效。
 * 中止后原 Promise 仍在跑，故补一个 `catch` 吞掉它的后续拒绝，避免未处理拒绝告警。
 *
 * @param {Promise|*} promise 待等待的 Promise（或普通值）
 * @param {AbortSignal} [signal] 中止信号；缺省时直接透传
 * @returns {Promise<*>} 可中止的等待
 */
function withSignal(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  // 已中止：先给原 Promise 挂一个空 catch（吞掉它的迟到拒绝，避免未处理拒绝告警），再立刻拒绝
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.reject(abortReason(signal)); }
  // Promise 执行器：把"中止"与"原 Promise 结束"两条路都接上，并保证两边都摘掉监听器
  return new Promise((resolve, reject) => {
    // 中止回调：先摘监听器再拒绝，保证只触发一次、不残留
    const abort = () => { signal.removeEventListener('abort', abort); reject(abortReason(signal)); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      // 成功路径：同样先摘监听器，避免作用域结束后仍被中止回调影响
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      // 失败路径：原样透传上游错误（不替换成取消错误）
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

/**
 * 创建一个请求作用域：合并外部信号与截止时间，提供 `run`／`check`／`close`。
 *
 * 使用约定：`close()` 必须在作用域结束时调用（清定时器、摘监听器），否则会泄漏定时器。
 * `check()` 在"接受任何结果之前"调用，用于兜住定时器延迟触发的情况。
 *
 * @param {{signal?: AbortSignal, deadlineAt?: number}} [opts] 外部信号与绝对截止时刻（毫秒）
 * @returns {{signal: AbortSignal, run: Function, check: Function, close: Function}} 作用域
 */
function requestScope({ signal, deadlineAt } = {}) {
  const controller = new AbortController();
  let timer = null;
  // 外部中止 → 透传到本作用域的信号（原因取外部原因，便于区分超时与主动取消）
  const abort = () => controller.abort(abortReason(signal));
  if (signal?.aborted) abort();
  else if (signal) signal.addEventListener('abort', abort, { once: true });
  if (!controller.signal.aborted && Number.isFinite(deadlineAt)) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) controller.abort(deadlineError());
    // 定时器回调：到点即中止（只是加速器，真正判据在 check() 里按真实时间再核一次）
    else timer = setTimeout(() => controller.abort(deadlineError()), remaining);
  }
  // 接受结果前的最终核对：定时器可能被同步工作拖延，故按真实时间再判一次
  const check = () => {
    // 定时器可能因同步工作延迟触发，接受结果之前也必须核对真实截止时间。
    if (!controller.signal.aborted && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) controller.abort(deadlineError());
    if (controller.signal.aborted) throw abortReason(controller.signal);
  };
  return { signal:controller.signal,
    /**
     * 在作用域内执行：先核对截止时间，再把工作接入可中止等待，最后再核对一次。
     *
     * 传函数时**延迟到核对之后才调用**（避免"已经超时还去发起请求"）；
     * 传 Promise 时无法阻止它已经启动，故超时路径只补 `catch` 防止未处理拒绝。
     *
     * @param {Function|Promise} promise 工作（函数或 Promise）
     * @returns {Promise<*>} 工作结果
     */
    run(promise) {
      try { check(); }
      catch (error) {
        // 传进来的是已经启动的 Promise：无法阻止它继续跑，只能吞掉它的迟到拒绝
        if (typeof promise !== 'function') Promise.resolve(promise).catch(() => {});
        return Promise.reject(error);
      }
      const work = typeof promise === 'function' ? promise() : promise;
      // 结果核对：拿到值之后、交给调用方之前，再按真实时间核一次截止
      return withSignal(work, controller.signal).then(value => { check(); return value; });
    },
    check,
    /** 结束作用域：清定时器并摘掉外部监听器（必须调用，否则泄漏） */
    close() { if (timer !== null) clearTimeout(timer); signal?.removeEventListener('abort', abort); },
  };
}

/**
 * 可中止的定时等待（退避等场景使用）。
 *
 * 中止时立即 reject 并清掉定时器；正常到点则先摘监听器再 resolve。
 *
 * @param {number} ms 等待毫秒数
 * @param {AbortSignal} [signal] 中止信号
 * @returns {Promise<void>} 到点或被中止
 */
function wait(ms, signal) {
  // Promise 执行器：正常到点与中途被中止两条路，都必须清掉定时器/监听器
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortReason(signal)); return; }
    // 中止回调：先清定时器再拒绝，避免"已取消却仍到点 resolve"
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(abortReason(signal)); };
    // 定时器回调：到点先摘监听器再 resolve（避免已到点却仍被中止回调打断）
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
module.exports = { requestScope, withSignal, abortReason, deadlineError, wait };
