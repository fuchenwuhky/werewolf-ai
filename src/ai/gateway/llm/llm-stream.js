/**
 * llm-stream.js — LLM SSE 流式数据解析器
 *
 * 逐块解析 data: 行，累积正文与思考过程并触发增量回调，
 * 兼顾连接取消与流资源释放。
 */
'use strict';

const { abortReason, withSignal } = require('../../../platform/request/scope');

/**
 * 消费 SSE 流并实时产出内容与思考增量
 * @param {Response} res - HTTP 响应对象
 * @param {Function} [onDelta] - 增量回调 ({content, reasoning}) => void
 * @param {number} startedAt - 请求发出时刻（用于高精计算 TTFT）
 * @param {AbortSignal} [signal] - 中止信号
 * @param {Function} [onUsage] - 用量回调 (usage) => void
 * @returns {Promise<{content: string, reasoning: string, usage: object|null, finishReason: string|null, ttftMs: number|null, error: object|null}>}
 */
async function consumeSse(res, onDelta, startedAt, signal, onUsage) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  let ttftMs = null;
  let errorPayload = null;
  const t0 = Number.isFinite(startedAt) ? startedAt : Date.now();
  let ended = false;
  const cancel = () => { reader.cancel(abortReason(signal)).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });

  try {
    for (;;) {
      const { done, value } = await withSignal(reader.read(), signal);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { ended = true; break; }
        if (!data) continue;
        let j;
        try { j = JSON.parse(data); } catch (_) { continue; }
        if (j.usage) {
          usage = j.usage;
          if (onUsage) onUsage(usage);
        }
        if (j.error) {
          errorPayload = j.error;
          continue;
        }
        const ch = j.choices && j.choices[0];
        if (!ch) continue;
        if (ch.finish_reason) finishReason = ch.finish_reason;
        const d = ch.delta || ch.message || {};
        const dc = typeof d.content === 'string' ? d.content : '';
        const rawR = d.reasoning_content != null ? d.reasoning_content : d.reasoning;
        const dr = typeof rawR === 'string' ? rawR : '';
        if (dc || dr) {
          if (ttftMs == null) ttftMs = Date.now() - t0;
          content += dc;
          reasoning += dr;
          if (onDelta) {
            try { onDelta({ content: dc, reasoning: dr }); } catch (_) {}
          }
        }
      }
      if (ended) break;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (ended) reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch (_) {}
  }
  return { content, reasoning, usage, finishReason, ttftMs, error: errorPayload };
}

module.exports = {
  consumeSse,
};
