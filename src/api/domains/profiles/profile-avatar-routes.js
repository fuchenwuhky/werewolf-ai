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
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {URLSearchParams} query 查询参数（含 v 版本哈希）
 */
function handleGetProfileAvatar(api, req, res, pid, query) {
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
