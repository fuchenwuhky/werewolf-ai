/**
 * store-validation.js — 本机玩家档案字段校验、异常定义与工具函数
 *
 * 负责玩家档案创建与更新过程中的昵称/简介长度（按码点计算）、
 * 头像白名单、UUID 合法性断言以及错误类定义。
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const MAX_NICKNAME = 20;
const MAX_BIO = 100;
const AVATARS = ['scholar', 'hunter', 'seer', 'wolf', 'witch', 'night', 'candle', 'mask'];

/** 并发冲突（乐观锁 revision 不匹配）：调用方应重新读取后再改，不要盲目重试同一份数据 */
class ConflictError extends Error {
  /**
   * @param {string} msg 面向调用方的说明
   */
  constructor(msg) { super(msg); this.code = 409; }
}
/** 输入不合法（字段缺失、超长、格式不对）：调用方应修正请求，重试无用 */
class ValidationError extends Error {
  /**
   * @param {string} msg 面向调用方的说明
   */
  constructor(msg) { super(msg); this.code = 400; }
}
/** 目标不存在（档案已被删除或 id 不对）：与"无权限"区分开，便于前端给出正确提示 */
class NotFoundError extends Error {
  /**
   * @param {string} msg 面向调用方的说明
   */
  constructor(msg) { super(msg); this.code = 404; }
}

/** 生成随机 UUID */
function newId() {
  return crypto.randomUUID();
}

/** 校验是否为合法 UUID */
function isValidId(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** 长度按码点计（Unicode 字符数） */
const cpLen = (s) => [...s].length;

/** 昵称清洗与校验 */
function cleanNickname(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s.length) throw new ValidationError('昵称不能为空');
  if (cpLen(s) > MAX_NICKNAME) throw new ValidationError(`昵称最长 ${MAX_NICKNAME} 个字符`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new ValidationError('昵称含非法控制字符');
  return s;
}

/** 个人简介清洗与校验 */
function cleanBio(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (cpLen(s) > MAX_BIO) throw new ValidationError(`简介最长 ${MAX_BIO} 个字符`);
  return s;
}

/** 头像标识白名单校验 */
function cleanAvatar(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return 'scholar';
  if (!AVATARS.includes(s)) throw new ValidationError(`未知头像：${s}`);
  return s;
}

/** 计算自定义头像访问 URL */
function avatarUrlOf(prof) {
  const ca = prof && prof.customAvatar;
  if (!ca || !ca.sha256) return null;
  return `/api/profiles/${prof.id}/avatar?v=${ca.sha256}`;
}

/** 安全读取文件或返回 null */
function readFileOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

module.exports = {
  SCHEMA_VERSION,
  MAX_NICKNAME,
  MAX_BIO,
  AVATARS,
  ConflictError,
  ValidationError,
  NotFoundError,
  newId,
  isValidId,
  cpLen,
  cleanNickname,
  cleanBio,
  cleanAvatar,
  avatarUrlOf,
  readFileOrNull,
};
