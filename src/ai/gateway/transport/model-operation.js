/** Device model diagnostics: one operation, bounded time, socket-owned cancellation. */
'use strict';
const { requestScope } = require('../../../platform/request/scope');
const BUDGET = Object.freeze({ test: 40000, probe: 160000 });
function failure(code, errorCode) { return Object.assign(new Error(errorCode), { code, errorCode }); }
function create({ req, res, kind, budgetMs = BUDGET[kind], isCurrent }) {
  const controller = new AbortController();
  const timeout = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.min(budgetMs, BUDGET[kind]) : BUDGET[kind];
  const scope = requestScope({ signal: controller.signal, deadlineAt: Date.now() + timeout });
  const disconnect = () => controller.abort(failure(499, 'MODEL_OPERATION_CANCELLED'));
  // IncomingMessage.close also fires after a normal request body: only aborted or an unfinished response cancels.
  const responseClose = () => { if (!res.writableEnded) disconnect(); };
  req.once?.('aborted', disconnect); res.once?.('close', responseClose);
  if (req.aborted || res.destroyed) disconnect();
  const check = () => {
    scope.check();
    if (!isCurrent()) throw failure(409, 'CONFIG_VERIFICATION_STALE');
  };
  return {
    signal: scope.signal, timeout,
    check,
    run: work => scope.run(() => { check(); return work(scope.signal); }),
    invalidate() { controller.abort(failure(409, 'CONFIG_VERIFICATION_STALE')); },
    cancel: disconnect,
    close() { scope.close(); req.removeListener?.('aborted', disconnect); res.removeListener?.('close', responseClose); },
  };
}
module.exports = { create, BUDGET, failure };
