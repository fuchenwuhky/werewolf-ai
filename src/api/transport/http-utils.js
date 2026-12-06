/**
 * @file http-utils.js - HTTP 传输层工具函数
 * @description 提供 HTTP 状态码归一化、JSON 响应封装、ETag 比对、版本头解析与请求体流式读取。
 */
'use strict';

const { errorEnvelope } = require('../../platform/errors/http-error');
const { AVATAR_MIME, MAX_AVATAR_BYTES } = require('../../profiles/avatar/avatar');

/**
 * 归一化 HTTP 状态码
 * 业务语义错误（ValidationError/NotFoundError等）数字码原样透传；
 * 字符串错误码（如 Node 的 EPERM/ENOENT）必须归一化为 500，防止响应异常。
 *
 * @param {object|number|string} e 错误对象或状态码
 * @param {number} [fallback=500] 默认状态码
 * @returns {number} 合法的 100-599 状态码
 */
function statusOf(e, fallback = 500) {
  const raw = e && typeof e === 'object' ? e.code : e;
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : 500;
}

/**
 * 向客户端写出 JSON 响应，自动处理错误封包与禁用缓存策略
 *
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {number} code HTTP 状态码
 * @param {any} data 响应数据负载
 */
function json(res, code, data) {
  const status = statusOf(code);
  const body = JSON.stringify(errorEnvelope(status, data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 检查 If-None-Match 请求头是否命中给定 ETag（支持逗号分隔列表与弱校验）
 *
 * @param {string|undefined} ifNoneMatch 请求头 If-None-Match 内容
 * @param {string} etag 期望比对的目标 ETag
 * @returns {boolean} 是否匹配
 */
function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  // 逐个候选项比对：支持 `*` 通配、强匹配、以及 `W/` 弱校验前缀
  return String(ifNoneMatch).split(',').some((t) => {
    const s = t.trim();
    return s === '*' || s === etag || s === `W/${etag}`;
  });
}

/**
 * 解析 X-Profile-Revision 请求头中的版本控制整数（M1 §4.3 乐观锁机制）
 *
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @returns {number|undefined} 版本整数（缺省时返回 undefined）
 * @throws {Error} 若提供了非整数或负数则抛出 400 错误
 */
function parseProfileRevisionHeader(req) {
  const raw = req.headers && req.headers['x-profile-revision'];
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) {
    throw Object.assign(new Error('X-Profile-Revision 必须是整数'), { code: 400 });
  }
  return n;
}

/**
 * 安全读取并解析 JSON 请求体，限制最大读取字节数以防 DoS
 *
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {number} [limit=2097152] 最大读取字节限制（默认 2MB）
 * @returns {Promise<any>} 解析后的 JSON 对象
 */
async function readBody(req, limit = 2 * 1024 * 1024) {
  const ctype = String((req.headers && req.headers['content-type']) || '');
  const ctl = ctype.toLowerCase();
  if (ctype && !ctl.includes('application/json') && !ctl.includes('text/plain')) {
    throw Object.assign(new Error('Content-Type 必须是 application/json'), { code: 415 });
  }
  // Promise 执行器：按流式累积分片，超限立刻拒绝并停止累积（不把超大体积留在内存里）
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let over = false;
    // 数据分片回调：累加体积；一旦超限只拒绝一次，之后不再收分片
    req.on('data', (c) => {
      size += c.length;
      if (size > limit && !over) {
        over = true;
        reject(Object.assign(new Error('请求体过大'), { code: 413 }));
        return;
      }
      if (!over) chunks.push(c);
    });
    // 结束回调：已超限则什么都不做（避免"先 reject 后 resolve"的重复结算）；空体按空对象处理
    req.on('end', () => {
      if (over) return;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(Object.assign(new Error('JSON 解析失败'), { code: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 读取原始二进制头像请求体（M1 §4.3 头像上传专用）
 *
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @returns {Promise<Buffer>} 二进制图片 Buffer
 */
async function readAvatarBody(req) {
  const ctype = String((req.headers && req.headers['content-type']) || '').trim().toLowerCase();
  if (ctype !== AVATAR_MIME) {
    throw Object.assign(new Error(`Content-Type 必须是 ${AVATAR_MIME}`), { code: 415 });
  }
  // Promise 执行器：头像走二进制路径，与 JSON 路径的区别是不做解析且上限更小
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let over = false;
    // 数据分片回调：累加体积；超限只拒绝一次并停止累积
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_AVATAR_BYTES && !over) {
        over = true;
        reject(Object.assign(new Error(`头像超过上限 ${MAX_AVATAR_BYTES / 1048576} MiB`), { code: 413 }));
        return;
      }
      if (!over) chunks.push(c);
    });
    // 结束回调：已超限则不重复结算；0 字节视为用户错误（400）而不是服务端故障
    req.on('end', () => {
      if (over) return;
      if (!size) return reject(Object.assign(new Error('头像数据为空（0 字节）'), { code: 400 }));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

const { checkRateAllow } = require('./rate-limiter');

module.exports = {
  statusOf,
  json,
  etagMatches,
  parseProfileRevisionHeader,
  readBody,
  readAvatarBody,
  isRateAllowed: checkRateAllow,
};
