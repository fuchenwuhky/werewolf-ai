/** Device model diagnostics: one operation, bounded time, socket-owned cancellation. */
'use strict';
const { requestScope } = require('../../../platform/request/scope');
const BUDGET = Object.freeze({ test: 40000, probe: 160000 });

/**
 * 构造带错误码的失败错误
 *
 * 约定：`code` 用 HTTP 语义供程序判定，`errorCode` 供前端与审计识别，两者同时挂到错误对象上；
 * 错误信息直接用 errorCode，日志与响应里都能一眼看出失败原因。
 *
 * @param {number} code - HTTP 语义状态码
 * @param {string} errorCode - 对外错误码
 * @returns {Error} 带 code 与 errorCode 的错误
 */
function failure(code, errorCode) { return Object.assign(new Error(errorCode), { code, errorCode }); }

/**
 * 建立一次设备模型诊断操作（连通性测试或模型探测）
 *
 * 约定：
 * - 预算取调用方给值与操作类型上限的**较小者**，且必须是有限正数，否则回落到类型上限；
 * - 取消由 socket 所有权驱动：请求中止、或响应尚未写完就关闭时立刻中止；正常读完响应体后的
 *   close 不算取消（否则会把成功的结果误判成取消）；
 * - 每次执行前都核对"是否仍是当前操作"，配置已被替换时按过期失败，绝不把旧配置的结论当成
 *   新配置的验证结果。
 *
 * @param {object} spec - 操作参数（req/res 为 socket、kind 为操作类型、budgetMs 为预算、isCurrent 为当前性判定）
 * @returns {object} 操作句柄（signal/timeout/check/run/invalidate/cancel/close）
 */
function create({ req, res, kind, budgetMs = BUDGET[kind], isCurrent }) {
  const controller = new AbortController();
  const timeout = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.min(budgetMs, BUDGET[kind]) : BUDGET[kind];
  const scope = requestScope({ signal: controller.signal, deadlineAt: Date.now() + timeout });
  // 取消动作：以 499 标记"客户端主动取消"，与真实失败区分开
  const disconnect = () => controller.abort(failure(499, 'MODEL_OPERATION_CANCELLED'));
  // IncomingMessage.close also fires after a normal request body: only aborted or an unfinished response cancels.
  const responseClose = () => { if (!res.writableEnded) disconnect(); };
  req.once?.('aborted', disconnect); res.once?.('close', responseClose);
  if (req.aborted || res.destroyed) disconnect();
  // 执行前的核对：作用域本身未过期，且配置仍是当前这一份
  const check = () => {
    scope.check();
    if (!isCurrent()) throw failure(409, 'CONFIG_VERIFICATION_STALE');
  };
  return {
    signal: scope.signal, timeout,
    check,
    // 执行体包装：把工作放进作用域内，开工前做一次完整核对，并把作用域信号交给工作
    run: work => scope.run(() => { check(); return work(scope.signal); }),
    // 配置被替换时让本次操作失效：此后任何核对都按"已过期"失败
    invalidate() { controller.abort(failure(409, 'CONFIG_VERIFICATION_STALE')); },
    cancel: disconnect,
    // 收尾：关闭作用域并摘掉 socket 监听，避免残留监听干扰后续请求
    close() { scope.close(); req.removeListener?.('aborted', disconnect); res.removeListener?.('close', responseClose); },
  };
}
module.exports = { create, BUDGET, failure };
