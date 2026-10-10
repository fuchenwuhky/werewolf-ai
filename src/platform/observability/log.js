/**
 * @file 开发者日志系统。
 *
 * 三条输出通道（同一条日志同时走完）：
 *   1. **控制台**：带级别颜色；`error` 走 stderr（便于与正常输出分离），其余走 stdout；
 *   2. **文件**：`<dir>/server.log` 全局，外加按局的 `<dir>/game-<id>.log`（仅当该局日志已开启）；
 *   3. **内存环形缓冲**：供上帝面板查看器按 `seq` 增量拉取。
 *
 * 语义要点（改动前请先读这里）：
 *   · **日志绝不影响业务**：目录建不出来只是写不了文件，不抛错、不阻断启动；
 *     监听器抛错也只吞掉（日志不能把业务带崩）；
 *   · **`seq` 单调递增**：查看器靠它做增量拉取，因此**每次调用都要占一个号**（即使被级别过滤掉则提前返回，不占号）；
 *   · **gameId 路由**：只有 `data.gameId` 存在且该局日志已开启时才写分文件，`server.log` 始终不受影响；
 *   · **API key 永不进日志**：`maskKey` 是唯一展示口径。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_COLOR = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };
const RESET = '\x1b[0m';

/** 开发者日志器：控制台 + 文件 + 内存环形缓冲 */
class Logger {
  /**
   * @param {{level?: string, dir?: string, ringSize?: number}} [opts] 级别、日志目录、环形缓冲容量
   */
  constructor(opts = {}) {
    this.level = LEVELS[opts.level] !== undefined ? opts.level : (process.env.LOG_LEVEL || 'debug');
    this.dir = opts.dir || path.join(process.cwd(), 'logs');
    this.ringSize = opts.ringSize || 2000;
    this.ring = [];       // 内存缓冲（上帝面板日志查看器）
    this._seq = 0;
    this._listeners = new Set();
    this.gameStreams = new Map(); // gameId → fs write stream
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.serverStream = fs.createWriteStream(path.join(this.dir, 'server.log'), { flags: 'a' });
    } catch (e) {
      // 建不出日志目录只降级为"不写文件"：日志故障绝不能阻断服务启动
      this.serverStream = null;
      process.stderr.write(`[log] 无法创建日志目录：${e.message}\n`);
    }
  }

  /**
   * 写一条日志（三个通道一起走）。
   *
   * @param {string} moduleName 模块名（用于过滤与展示）
   * @param {'debug'|'info'|'warn'|'error'} level 级别；低于当前级别直接丢弃（且**不占 seq**）
   * @param {*} message 消息（会转成字符串）
   * @param {*} [data] 附加数据（`Error` 会被转成 message+stack）
   * @returns {void}
   */
  log(moduleName, level, message, data) {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const entry = {
      seq: ++this._seq,
      ts: Date.now(),
      time: new Date().toISOString(),
      level, module: moduleName, msg: String(message),
      data: data === undefined ? undefined : safeJson(data),
    };
    // 控制台
    const color = LEVEL_COLOR[level] || '';
    const line = `${color}[${entry.time.slice(11, 23)}][${level.toUpperCase()}][${moduleName}]${RESET} ${entry.msg}`;
    // error 走 stderr，便于把故障输出与正常输出分开；其余走 stdout
    if (level === 'error') process.stderr.write(line + (entry.data ? `\n  data: ${JSON.stringify(entry.data).slice(0, 2000)}` : '') + '\n');
    else process.stdout.write(line + '\n');
    // 文件
    const jsonLine = JSON.stringify(entry) + '\n';
    if (this.serverStream) this.serverStream.write(jsonLine);
    // 按局分文件：仅当 data 带 gameId 且该局日志已开启
    this.writeGameLine(entry, jsonLine);
    // 内存环形缓冲
    this.ring.push(entry);
    // 超出容量时从头部丢弃，保证环形缓冲有界
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    // 通知监听器：单个监听器抛错不影响其它监听器，也绝不冒泡到业务
    for (const fn of this._listeners) { try { fn(entry); } catch (_) { /* ignore */ } }
  }

  /**
   * 把日志行写入该局的独立文件（若该局日志已开启）。
   *
   * 抽成独立方法：让 `log()` 保持"一条日志只做一件事"的线性结构，便于阅读。
   *
   * @param {object} entry 日志条目
   * @param {string} jsonLine 已序列化的一行
   * @returns {void}
   */
  writeGameLine(entry, jsonLine) {
    const gid = entry.data && entry.data.gameId;
    if (gid && this.gameStreams.has(gid)) this.gameStreams.get(gid).write(jsonLine);
  }

  /**
   * 写 debug 级日志。
   *
   * @param {string} mod 模块名
   * @param {*} msg 消息
   * @param {*} [data] 附加数据
   * @returns {void}
   */
  debug(mod, msg, data) { this.log(mod, 'debug', msg, data); }

  /**
   * 写 info 级日志。
   *
   * @param {string} mod 模块名
   * @param {*} msg 消息
   * @param {*} [data] 附加数据
   * @returns {void}
   */
  info(mod, msg, data) { this.log(mod, 'info', msg, data); }

  /**
   * 写 warn 级日志。
   *
   * @param {string} mod 模块名
   * @param {*} msg 消息
   * @param {*} [data] 附加数据
   * @returns {void}
   */
  warn(mod, msg, data) { this.log(mod, 'warn', msg, data); }

  /**
   * 写 error 级日志（走 stderr）。
   *
   * @param {string} mod 模块名
   * @param {*} msg 消息
   * @param {*} [data] 附加数据
   * @returns {void}
   */
  error(mod, msg, data) { this.log(mod, 'error', msg, data); }

  /**
   * 按局开启独立日志文件（重复开启会覆盖流引用，由调用方保证只开一次）。
   *
   * @param {string} gameId 对局 id
   * @returns {void}
   */
  openGameLog(gameId) {
    try {
      const ws = fs.createWriteStream(path.join(this.dir, `game-${gameId}.log`), { flags: 'a' });
      this.gameStreams.set(gameId, ws);
    } catch (e) { this.warn('log', `无法创建对局日志文件 ${gameId}: ${e.message}`); }
  }

  /**
   * 关闭并移除某局的日志文件流（幂等：未开启时什么也不做）。
   *
   * @param {string} gameId 对局 id
   * @returns {void}
   */
  closeGameLog(gameId) {
    const ws = this.gameStreams.get(gameId);
    if (ws) { ws.end(); this.gameStreams.delete(gameId); }
  }

  /**
   * 上帝面板日志查询：按级别／模块过滤，并按 `seq` 做增量。
   *
   * @param {{afterSeq?: number, level?: string, module?: string, limit?: number}} [opts] 过滤条件
   * @returns {Array<object>} 取最近 `limit` 条（按 seq 升序）
   */
  query({ afterSeq = 0, level, module: mod, limit = 500 } = {}) {
    // 增量：只要序号大于游标的（查看器据此续拉）
    let rows = this.ring.filter((r) => r.seq > afterSeq);
    // 级别过滤是"至少该级别"（warn 会带出 error）
    if (level && LEVELS[level] !== undefined) rows = rows.filter((r) => LEVELS[r.level] >= LEVELS[level]);
    // 模块过滤：精确匹配模块名（不做前缀匹配，避免把 log 与 logger 混在一起）
    if (mod) rows = rows.filter((r) => r.module === mod);
    return rows.slice(-limit);
  }

  /**
   * 订阅新日志；返回取消订阅函数。
   *
   * @param {Function} fn 监听器
   * @returns {Function} 取消订阅
   */
  tail(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
}

/**
 * 让附加数据可安全序列化：`Error` 转成 message+stack（否则 JSON 里会变成空对象）。
 *
 * @param {*} data 原始数据
 * @returns {*} 可序列化数据
 */
function safeJson(data) {
  if (data instanceof Error) return { message: data.message, stack: data.stack };
  return data;
}

/**
 * 掩码 API key 后用于展示（**唯一**允许展示 key 的口径）。
 *
 * @param {string} key 原始 key
 * @returns {string} 掩码后的展示文本（未设置时返回中文占位）
 */
function maskKey(key) {
  if (!key) return '(未设置)';
  if (key.length <= 8) return key.slice(0, 2) + '****';
  return key.slice(0, 4) + '****' + key.slice(-4);
}

/**
 * 给日志器盖 gameId 戳：包装器写入的每条日志 `data` 都带 gameId，
 * 从而被 `Logger` 路由到 `game-<id>.log`（`server.log` 不受影响）。
 * 引擎与该对局的 AI 调用都应使用包装后的日志器。
 *
 * 非对象 data 会被包成 `{ gameId, data }`（不丢原始值）；数组也走这条包装路径。
 *
 * @param {Logger} base 基础日志器
 * @param {string} gameId 对局 id
 * @returns {object} 带 gameId 戳的日志器（透传 openGameLog／closeGameLog／query／tail）
 */
function makeGameLogger(base, gameId) {
  /**
   * 为某个级别生成"盖戳后转发"的函数。
   *
   * @param {string} name 级别方法名
   * @returns {Function} 包装后的日志方法
   */
  const call = (name) => (mod, msg, data) => {
    if (typeof base[name] !== 'function') return;
    // 对象就地展开加 gameId；其余形态（undefined／标量／数组）统一包成 { gameId, data }
    const stamped = data === undefined ? { gameId }
      : (data && typeof data === 'object' && !Array.isArray(data) ? { ...data, gameId } : { gameId, data });
    base[name](mod, msg, stamped);
  };
  return {
    debug: call('debug'), info: call('info'), warn: call('warn'), error: call('error'),
    openGameLog: typeof base.openGameLog === 'function' ? base.openGameLog.bind(base) : undefined,
    closeGameLog: typeof base.closeGameLog === 'function' ? base.closeGameLog.bind(base) : undefined,
    query: typeof base.query === 'function' ? base.query.bind(base) : undefined,
    tail: typeof base.tail === 'function' ? base.tail.bind(base) : undefined,
  };
}

module.exports = { Logger, maskKey, makeGameLogger };
