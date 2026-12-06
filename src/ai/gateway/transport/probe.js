/**
 * probe.js — 实测"某把 Key 到底允许多少并发"
 *
 * 为什么需要它：项目默认假定"1 把 Key 起手 1 条泳道"，但**没人知道服务商真正的额度**。
 * 自适应（scheduler 里的 AIMD）会慢慢收敛，但收敛过程要赔上几次 429；主动探测一次就能直接
 * 把起始值放到正确的位置。CLI（scripts/probe-concurrency.js）与设置页按钮共用这一份实现。
 *
 * 安全约束：
 *   · 每档只发 n 个 `max_tokens: 8` 的极短请求，不占用思考预算；
 *   · 一旦出现限流/配额错误**立即停止加档**（不硬撞限流）；
 *   · 只读配置，不写任何东西 —— 结论返回给调用方，由它决定要不要改额度。
 */
'use strict';
const { requestScope } = require('../../../platform/request/scope');
const MAX_REQUESTS = 64;

/** 探测预算耗尽的统一错误：调用方按 errorCode 识别，HTTP 语义为 422（请求本身没问题，是额度闸门拦下的） */
function costError() { return Object.assign(new Error('MODEL_PROBE_REQUEST_LIMIT'), { code: 422, errorCode: 'MODEL_PROBE_REQUEST_LIMIT' }); }

/** 从本次探测的请求预算里扣一个名额；扣不动就直接抛错 —— 先花再报错会让"总次数上限"形同虚设 */
function take(budget) { if (budget.remaining <= 0) throw costError(); budget.remaining--; }

/**
 * 把一次探测响应体解析成 token 用量。
 * 约定：解析失败或响应里没有 usage 字段都返回 null —— 探测结论以 HTTP 状态为准，不因用量缺失而改判。
 * @param {string} text 响应体原文
 * @returns {{promptTokens:number, cachedTokens:number, completionTokens:number}|null} 用量；无用量时 null
 */
function parseUsage(text) {
  try {
    const data = JSON.parse(text);
    if (data && data.usage) {
      return {
        promptTokens: Number(data.usage.prompt_tokens) || 0,
        cachedTokens: Number(data.usage.prompt_tokens_details?.cached_tokens) || 0,
        completionTokens: Number(data.usage.completion_tokens) || 0,
      };
    }
  } catch (_) { /* 非 JSON 响应按"无用量"处理，不影响这次探测的成败判定 */ }
  return null;
}

/**
 * 向用量记账回报一次探测的结局。
 * 约定：没开始过记账（reqId 为空）或调用方没接记账时静默跳过 —— 记账缺失绝不影响探测本身。
 * @param {object|null} accounting 记账接口（begin/sent/settle 皆可选）
 * @param {*} reqId 记账开始时拿到的请求标识
 * @param {object} fields 结局字段（status/usage/httpStatus/errorCode）
 */
function settleCall(accounting, reqId, fields) {
  if (reqId) accounting?.settle?.(reqId, fields);
}

/** 单次极短请求：探测专用，绕过调度器、不排队、不重试；超时与取消都由 requestScope 决定 */
async function defaultOneCall({ baseUrl, apiKey, model, timeoutMs = 20000, signal, accounting = null }) {
  const t0 = Date.now();
  const scope = requestScope({ signal, deadlineAt: Date.now() + timeoutMs });
  let reqId = null;
  try {
    reqId = accounting?.begin?.({ model });
    if (reqId) accounting.sent(reqId);
    // 探测工具按定义不能经调度器：排队会把"要测的额度"本身限掉，测出来的就不是服务商的真实上限
    const res = await scope.run(() => fetch(`${String(baseUrl).replace(/\/+$/, '')}/chat/completions`, { // lint-allow: 探测额度必须绕过调度器，见上一行说明
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
        temperature: 0,
      }),
      signal: scope.signal,
    }));
    const text = await scope.run(() => res.text()); // 读体也走同一个 scope：超时与取消对读体同样生效
    const parsedUsage = parseUsage(text);
    settleCall(accounting, reqId, { status: res.ok ? 'success' : 'failed', usage: parsedUsage, httpStatus: res.status });
    return { ok: res.ok, status: res.status, ms: Date.now() - t0, body: text.slice(0, 200), usage: parsedUsage };
  } catch (err) {
    // 取消与失败分开记账：被取消的请求不算"探测失败"，但同样不能算成功
    settleCall(accounting, reqId, { status: scope.signal.aborted ? 'cancelled' : 'failed', httpStatus: null, errorCode: 'PROBE_FAILED' });
    throw err;
  } finally {
    scope.close();
  }
}

/** 429 / 限流业务码 / 配额：都算"这一档过不去" */
function isRateLimited(r) {
  if (r.status === 429) return true;
  return /1302|429|rate|限流|too many|quota|配额/i.test(r.body || '');
}

/**
 * 档位上限的规范化。
 * 约定：非法值（非数字/NaN）按默认 4 处理，并收敛到 [1, 8] —— 档数必须可控，探测不能无限加档。
 * @param {*} value 调用方给的档位上限
 * @returns {number} 落在 1..8 的整数
 */
function normalizeMax(value) {
  return Math.max(1, Math.min(Math.floor(Number(value)) || 4, 8));
}

/**
 * 同一档的一次派发：真正并发 n 路 oneCall，并等它们全部收尾。
 * 约定：任一路被拒即整档失败（不完整的档不能当作并发证据）；scope 已取消时把取消原样抛出，
 * 绝不把取消转成"探测失败"或"部分成功"。
 * @param {number} n 本档并发路数
 * @param {object} ctx 派发上下文（scope/requestBudget/oneCall/baseUrl/apiKey/model/accounting）
 * @returns {Promise<{out: Array|null, error: Error|null}>} 成功时 out 按派发顺序给出 n 个结果；失败时 out 为 null
 */
async function dispatchTier(n, ctx) {
  try {
    const settled = await ctx.scope.run(() => Promise.allSettled(Array.from({ length: n }, (_, i) => { // lint-allow: 探测的并发即被测对象；等待所有同档请求收尾以免遗留在途请求
      take(ctx.requestBudget);
      return ctx.oneCall({ baseUrl: ctx.baseUrl, apiKey: ctx.apiKey, model: ctx.model, signal: ctx.scope.signal, tag: `n${n}-${i}`, accounting: ctx.accounting });
    })));
    const failed = settled.find(item => item.status === 'rejected'); // 有被拒的一路，就说明这一档没跑完整
    if (failed) throw failed.reason;
    return { out: settled.map(item => item.value), error: null }; // 全部成功：按派发顺序取回各路结果
  } catch (error) {
    ctx.scope.check(); // Cancellation must not be converted into a successful partial probe.
    return { out: null, error };
  }
}

/** 失败响应判定：只看结果里的 ok 标记（它已按 HTTP 2xx 语义给出），不在这里重复解释状态码 */
function isFailedResult(r) { return !r.ok; }

/**
 * 把"这一档存在失败响应"翻译成结论。
 * 约定：限流（含配额与业务限流码）算"额度边界"，fatal=true 让调用方停在这里；
 * 其它 HTTP 失败不构成额度证据（fatal=false），但同样终止加档 —— 不拿失败档当上限。
 * @param {number} n 本档并发路数
 * @param {Array} bad 本档的失败响应（至少一个）
 * @returns {{rateLimited:boolean, record:object, reason:string, fatal:boolean}} 该档的结论与结果记录
 */
function tierFailure(n, bad) {
  const rateLimited = bad.some(isRateLimited); // 只要有一路是限流，整档就按限流定性
  return {
    rateLimited,
    record: { n, ok: false, status: bad[0].status, rateLimited, body: (bad[0].body || '').slice(0, 120) },
    reason: rateLimited ? `并发 ${n} 触发限流（这就是额度边界）` : `并发 ${n} 返回 HTTP ${bad[0].status}`,
    fatal: rateLimited,
  };
}

/**
 * 汇总一档的结局。
 * 约定：全成功返回 null（可以继续加档）；请求异常一律 fatal=true（网络/Key 有问题，再加档没有意义），
 * 失败响应的定性交给 tierFailure。
 * @param {number} n 本档并发路数
 * @param {{out: Array|null, error: Error|null}} tier dispatchTier 的返回
 * @returns {{record:object, reason:string, fatal:boolean}|null} 结论；本档通过时 null
 */
function tierOutcome(n, tier) {
  if (tier.error) return { record: { n, ok: false, error: tier.error.message }, reason: `请求异常：${tier.error.message}`, fatal: true };
  const bad = tier.out.filter(isFailedResult);
  if (!bad.length) return null;
  return tierFailure(n, bad);
}

/**
 * 一档全成功时的时间统计。
 * 约定：wallMs 取该档最慢一路（真实墙钟），p50 取各路延迟的中位数；两者只用于展示与诊断，不参与额度判定。
 * @param {Array} out 本档全部成功的结果
 * @returns {{wallMs:number, p50:number}} 墙钟耗时与延迟中位数
 */
function tierTiming(out) {
  const ms = out.map((r) => r.ms).sort((a, b) => a - b); // 升序延迟序列，用来取中位数
  return { wallMs: Math.max(...out.map((r) => r.ms)), p50: ms[Math.floor(ms.length / 2)] };
}

/**
 * 探测主体：从 1 并发逐档往上加，失败即停。
 * 约定：limit 只记"**已知**能跑通的最高并发"（失败档的前一档，至少 1）；fatal 表示"再往上试没有意义"。
 * @param {object} ctx 已解析好的探测上下文（baseUrl/apiKey/model/max/oneCall/scope/requestBudget/accounting）
 * @returns {Promise<{limit:number, tested:number, reason:string, results:Array, fatal:boolean}>} 探测结论
 */
async function runProbe(ctx) {
  const { baseUrl, apiKey, model, max, oneCall, scope, requestBudget, accounting } = ctx;
  scope.check();
  const results = [];
  let limit = 1;
  let reason = '未能完成任何一档（检查网络/Key）';
  if (!baseUrl || !apiKey || !model) {
    return { limit: 1, tested: 0, reason: '缺少 baseUrl/model/apiKey', results, fatal: true };
  }
  for (let n = 1; n <= max; n++) {
    scope.check();
    // Reserve the whole round before dispatch: an incomplete round is not concurrency evidence.
    if (requestBudget.remaining < n) throw costError();
    const tier = await dispatchTier(n, { scope, requestBudget, oneCall, baseUrl, apiKey, model, accounting });
    const failure = tierOutcome(n, tier);
    if (failure) {
      results.push(failure.record);
      return { limit, tested: n, reason: failure.reason, results, fatal: failure.fatal };
    }
    results.push({ n, ok: true, ...tierTiming(tier.out) }); // 成功档：并发数 + 时间统计
    limit = n;
    reason = `探到 ${n} 并发全部成功`;
  }
  if (limit >= max) reason = `探到本次上限 ${max} 并发全部成功（可能还能更高，用 --max 加大再试）`;
  return { limit, tested: results.length, reason, results, fatal: false };
}

/**
 * 探一把 Key：从 1 并发逐档往上加，失败即停。
 * 约定：本次探测独占一个 scope，无论成败都在 finally 里关掉；档位上限先规范化再开探。
 * @param {object} [options] 探测参数（baseUrl/apiKey/model/max/oneCall/signal/deadlineAt/requestBudget/accounting）
 * @returns {Promise<{limit:number, tested:number, reason:string, results:Array, fatal:boolean}>}
 *   limit 语义 = "**已知**能跑通的最高并发"（失败档的前一档，至少 1）
 */
async function probeKey({ baseUrl, apiKey, model, max = 4, oneCall = defaultOneCall, signal, deadlineAt, requestBudget = { remaining: MAX_REQUESTS }, accounting = null } = {}) {
  const cap = normalizeMax(max);
  const scope = requestScope({ signal, deadlineAt });
  try {
    return await runProbe({ baseUrl, apiKey, model, max: cap, oneCall, scope, requestBudget, accounting });
  } finally { scope.close(); }
}

/**
 * 总预算闸门：单把 Key 探到 max 档要发 max×(max+1)/2 次请求，多把 Key 再相乘；超上限直接拒绝。
 * 约定：先算总账再动手 —— 不允许"探到一半才发现超预算"。
 * @param {number} keyCount 待探测的 Key 把数
 * @param {number} max 每把 Key 的最高档位
 */
function assertProbeBudget(keyCount, max) {
  if (keyCount * max * (max + 1) / 2 > MAX_REQUESTS) throw costError();
}

/**
 * 逐把 Key 串行探测（同一账号的多把 Key 会互相干扰，串行结论才干净），共用一份请求预算。
 * 约定：每把 Key 的结论都带上原始下标与掩码后的 Key，便于逐把展示又不泄露凭据。
 * @param {object} cfg 配置（取 baseUrl 与 modelFast/model）
 * @param {Array<string>} list 待探测的 Key 列表
 * @param {object} opts 已规范化的探测参数（max/oneCall/signal/deadlineAt/accounting）
 * @returns {Promise<Array>} 逐把 Key 的探测结论
 */
async function runKeys(cfg, list, { max, oneCall, signal, deadlineAt, accounting }) {
  const out = [];
  const requestBudget = { remaining: MAX_REQUESTS };
  for (let i = 0; i < list.length; i++) {
    const r = await probeKey({ baseUrl: cfg.baseUrl, apiKey: list[i], model: cfg.modelFast || cfg.model, max, oneCall, signal, deadlineAt, requestBudget, accounting });
    out.push({ index: i, key: mask(list[i]), ...r }); // 下标与掩码 Key 在前，探测结论原样展开在后
  }
  return out;
}

/**
 * 探所有 Key（串行：同一账号的多把 Key 会互相干扰，逐把探结论才干净）。
 * 约定：keys 为空时退回配置里的单把 apiKey；总请求数在开探前一次性核算，超上限直接拒绝。
 * @param {object} cfg 配置（apiKey/baseUrl/modelFast/model）
 * @param {object} [options] 探测参数（max/keys/oneCall/signal/deadlineAt/accounting）
 * @returns {Promise<Array>} 逐把 Key 的探测结论
 */
async function probeKeys(cfg, options = {}) {
  const { max = 4, keys = null, oneCall = defaultOneCall, signal, deadlineAt, accounting = null } = options;
  const list = keys && keys.length ? keys : [cfg.apiKey].filter(Boolean); // 未指定列表（或空列表）时退回单把 apiKey
  const cap = normalizeMax(max);
  assertProbeBudget(list.length, cap);
  return runKeys(cfg, list, { max: cap, oneCall, signal, deadlineAt, accounting });
}

/** 凭据掩码：短 Key 一律显示为四个星号，长 Key 只留头尾各 4 位，避免把 Key 写进日志或界面 */
function mask(k) {
  const s = String(k || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

module.exports = { probeKey, probeKeys, isRateLimited, defaultOneCall, mask };
