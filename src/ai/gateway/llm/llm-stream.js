/**
 * llm-stream.js — LLM SSE 流式数据解析器
 *
 * 逐块解析 data: 行，累积正文与思考过程并触发增量回调，
 * 兼顾连接取消与流资源释放。
 */
'use strict';

const { abortReason, withSignal } = require('../../../platform/request/scope');

/** 空回调：用于吞掉"尽力而为"的取消／释放失败，不改变主流程结果 */
const noop = () => {};

/**
 * 从一条选择项里取出正文与思考增量。
 *
 * 约定：字段不是字符串时给空串，绝不把 undefined / 数字拼进累积文本；
 * `reasoning_content` 为 null 或缺失时回落到 `reasoning`（服务商字段名不统一）。
 *
 * @param {object} ch 选择项（choices[0]）
 * @returns {{dc: string, dr: string}} 正文增量与思考增量
 */
function deltaOf(ch) {
  const d = ch.delta || ch.message || {};
  const dc = typeof d.content === 'string' ? d.content : '';
  const rawR = d.reasoning_content != null ? d.reasoning_content : d.reasoning;
  const dr = typeof rawR === 'string' ? rawR : '';
  return { dc, dr };
}

/**
 * 累积一次增量并触发回调。
 *
 * 约定：正文与思考都为空时不触发（不产生空增量事件）；首次有内容时记录 TTFT；
 * 回调抛出的异常被吞掉，不影响已累积的文本。
 *
 * @param {string} dc 正文增量
 * @param {string} dr 思考增量
 * @param {object} ctx 流上下文（含累积字段、t0 与增量回调）
 */
function emitDelta(dc, dr, ctx) {
  if (!dc && !dr) return;
  if (ctx.ttftMs == null) ctx.ttftMs = Date.now() - ctx.t0;
  ctx.content += dc;
  ctx.reasoning += dr;
  if (!ctx.onDelta) return;
  try { ctx.onDelta({ content: dc, reasoning: dr }); } catch (_) { /* 回调异常不影响累积 */ }
}

/**
 * 处理一条已解析的 JSON 负载：用量 → 错误 → 选择项增量（顺序与原实现一致）。
 *
 * 约定：`usage` 每次出现都覆盖并回调；`error` 只记录不抛出，由调用方在流结束后统一分类；
 * 没有 choices 的负载直接忽略。
 *
 * @param {object} j 已解析的 JSON 负载
 * @param {object} ctx 流上下文
 */
function applyPayload(j, ctx) {
  if (j.usage) {
    ctx.usage = j.usage;
    if (ctx.onUsage) ctx.onUsage(ctx.usage);
  }
  if (j.error) {
    ctx.error = j.error;
    return;
  }
  const ch = j.choices && j.choices[0];
  if (!ch) return;
  if (ch.finish_reason) ctx.finishReason = ch.finish_reason;
  const { dc, dr } = deltaOf(ch);
  emitDelta(dc, dr, ctx);
}

/**
 * 处理一条已经去掉换行并 trim 过的 SSE 行。
 *
 * 约定：只认 `data:` 行；注释行（以 `:` 开头）、其他字段行、空负载一律跳过；
 * `[DONE]` 表示流结束（返回 true，由调用方停止读取）；坏 JSON 静默跳过，不中断整条流。
 *
 * @param {string} line 已 trim 的一行
 * @param {object} ctx 流上下文
 * @returns {boolean} true = 收到结束标记，调用方应停止
 */
function applySseLine(line, ctx) {
  if (!line || line.startsWith(':')) return false;
  if (!line.startsWith('data:')) return false;
  const data = line.slice(5).trim();
  if (data === '[DONE]') return true;
  if (!data) return false;
  let j;
  try { j = JSON.parse(data); } catch (_) { return false; }
  applyPayload(j, ctx);
  return false;
}

/**
 * 持续读取响应流并按行解析，直到流结束或收到 `[DONE]`。
 *
 * 约定：每次 read 都经 `withSignal` 接入取消；跨块的半个 UTF-8 字符与半行分别由
 * TextDecoder 的 stream 模式与残留缓冲兜住，不丢字符、不重复处理同一行。
 *
 * @param {ReadableStreamDefaultReader} reader 响应体读取器
 * @param {TextDecoder} decoder UTF-8 解码器（以 stream 模式复用）
 * @param {AbortSignal} [signal] 中止信号
 * @param {object} ctx 流上下文（含残留缓冲 buf 与累积结果）
 * @returns {Promise<void>} 读取结束（含收到 [DONE] 的提前结束）
 */
async function pumpSse(reader, decoder, signal, ctx) {
  for (;;) {
    const { done, value } = await withSignal(reader.read(), signal);
    if (done) break;
    ctx.buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = ctx.buf.indexOf('\n')) >= 0) {
      const line = ctx.buf.slice(0, nl).trim();
      ctx.buf = ctx.buf.slice(nl + 1);
      if (applySseLine(line, ctx)) { ctx.ended = true; break; }
    }
    if (ctx.ended) break;
  }
}

/**
 * 消费 SSE 流并实时产出内容与思考增量
 *
 * 位置参数契约（调用方按位传参，不可调换）：res, onDelta, startedAt, signal, onUsage。
 * 第 4、5 个参数用 rest 收口以守住参数上限；缺省值与原签名一致（缺省即 undefined）。
 *
 * @param {Response} res - HTTP 响应对象
 * @param {Function} [onDelta] - 增量回调 ({content, reasoning}) => void
 * @param {number} startedAt - 请求发出时刻（用于高精计算 TTFT）
 * @param {AbortSignal} [signal] - 中止信号
 * @param {Function} [onUsage] - 用量回调 (usage) => void
 * @returns {Promise<{content: string, reasoning: string, usage: object|null, finishReason: string|null, ttftMs: number|null, error: object|null}>}
 */
async function consumeSse(res, onDelta, startedAt, ...rest) {
  const [signal, onUsage] = rest;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const ctx = {
    buf: '', content: '', reasoning: '', usage: null, finishReason: null,
    ttftMs: null, error: null, ended: false,
    onDelta, onUsage, t0: Number.isFinite(startedAt) ? startedAt : Date.now(),
  };
  // 取消回调：把中止原因交给 reader.cancel；取消失败不改写已经得到的流内容
  const cancel = () => { reader.cancel(abortReason(signal)).catch(noop); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await pumpSse(reader, decoder, signal, ctx);
  } finally {
    signal?.removeEventListener('abort', cancel);
    // 正常读到 [DONE] 时主动收流；异常退出时不额外 cancel，避免掩盖真实错误
    if (ctx.ended) reader.cancel().catch(noop);
    try { reader.releaseLock(); } catch (_) { /* 释放失败不影响已得到的结论 */ }
  }
  return { content: ctx.content, reasoning: ctx.reasoning, usage: ctx.usage, finishReason: ctx.finishReason, ttftMs: ctx.ttftMs, error: ctx.error };
}

module.exports = {
  consumeSse,
};
