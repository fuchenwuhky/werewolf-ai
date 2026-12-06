/**
 * @file profile-avatar-routes.js - 玩家自定义头像读写与清除路由
 * @description 处理 GET/PUT/DELETE /api/profiles/:id/avatar，支持强 ETag 协商与乐观并发控制。
 */
'use strict';

const { AVATAR_CACHE_CONTROL } = require('../../constants');
const { etagMatches, parseProfileRevisionHeader, readAvatarBody } = require('../../transport/http-utils');

/**
 * 处理 GET /api/profiles/:id/avatar 获取头像二进制图片
 *
 * HTTP 契约（不可改动）：
 *   · 读头像失败（档案不存在／无自定义头像／版本哈希不匹配）→ `api.statusOf(e, 404)` + `{ error: e.message }`；
 *   · 请求头 `If-None-Match` 命中当前 ETag → 304 空响应，仍带 ETag 与 Cache-Control；
 *   · 正常 → 200 + 图片字节，带 Content-Type／Content-Length／ETag／Cache-Control
 *     与 `X-Content-Type-Options: nosniff`。
 * 查询参数 `v` 是内容哈希：传了就要求磁盘上的头像哈希与之一致，用于防止缓存串图；
 * 未传则按档案当前头像返回。
 *
 * 参数契约（位置参数，`src/api/routing/route-dispatcher.js` 跨文件按位置调用，
 * **签名位置不可变**）：第 5 个实参 `query` 改用 `arguments[4]` 读取，与
 * `function handleGetProfileAvatar(api, req, res, pid, query)` 完全等价——同一位置的同一实参，
 * 未传时为 `undefined`，与原签名省略该实参的行为一致；函数 `length` 由 5 变 4，无调用方依赖它。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @returns {Promise<any>|void} 出错时返回 json 响应 Promise；成功时直接写响应后结束
 */
function handleGetProfileAvatar(api, req, res, pid) {
  const query = arguments[4];
  let av;
  try {
    av = api.profiles.readAvatar(pid, { expectedSha: query.get('v') || null });
  } catch (e) {
    return api.json(res, api.statusOf(e, 404), { error: e.message });
  }
  if (etagMatches(req.headers && req.headers['if-none-match'], av.etag)) {
    res.writeHead(304, { ETag: av.etag, 'Cache-Control': AVATAR_CACHE_CONTROL });
    return void res.end();
  }
  res.writeHead(200, {
    'Content-Type': av.mime,
    'Content-Length': String(av.data.length),
    ETag: av.etag,
    'Cache-Control': AVATAR_CACHE_CONTROL,
    'X-Content-Type-Options': 'nosniff',
  });
  return void res.end(av.data);
}

/**
 * 处理 PUT /api/profiles/:id/avatar 上传设置自定义头像
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
async function handlePutProfileAvatar(api, req, res, pid) {
  try {
    const expectedRevision = parseProfileRevisionHeader(req);
    const buffer = await readAvatarBody(req);
    const out = await api.profiles.setAvatar(pid, buffer, { expectedRevision });
    return api.json(res, 200, { profile: out.profile, avatarUrl: out.avatarUrl });
  } catch (e) {
    return api.json(res, api.statusOf(e, 400), { error: e.message });
  }
}

/**
 * 处理 DELETE /api/profiles/:id/avatar 清除自定义头像，回退为内置矢量徽记
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
async function handleDeleteProfileAvatar(api, req, res, pid) {
  try {
    const expectedRevision = parseProfileRevisionHeader(req);
    const out = await api.profiles.clearAvatar(pid, { expectedRevision });
    return api.json(res, 200, { profile: out.profile, avatarUrl: out.avatarUrl });
  } catch (e) {
    return api.json(res, api.statusOf(e, 400), { error: e.message });
  }
}

module.exports = {
  handleGetProfileAvatar,
  handlePutProfileAvatar,
  handleDeleteProfileAvatar,
  handleAvatarGet: handleGetProfileAvatar,
  handleAvatarPut: handlePutProfileAvatar,
  handleAvatarDelete: handleDeleteProfileAvatar,
};
