/**
 * device-ledger-store.js — 设备级请求使用账本持久化与原子存储管理
 *
 * 负责带 SHA-256 校验和的双写与原子重命名存储，确保在系统断电或意外退出时
 * 数据不被损坏，并能从暂存文件中恢复最新版本。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { failure, valid, initial } = require('./device-ledger-state');

/**
 * 计算数据的 SHA-256 哈希值
 * @param {string} value - 待哈希字符串
 * @returns {string} 十六进制哈希串
 */
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * 磁盘账本持久化管理类
 */
class DeviceLedgerStore {
  /**
   * @param {string} filePath - 目标存储文件路径
   * @param {object} [opts]
   * @param {object} [opts.io] - 文件系统 IO 接口（默认为 node:fs）
   */
  constructor(filePath, { io = fs } = {}) {
    this.filePath = filePath;
    this.io = io;
    this.ledger = null;
  }

  /**
   * 读取并校验单个账本文件；文件不存在返回 null，读失败或内容损坏抛 failure。
   * @param {string} target 主文件或 pending 文件路径
   * @returns {object|null} 合法状态对象或 null
   */
  readOne(target) {
    let raw;
    try {
      raw = this.io.readFileSync(target, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw failure();
    }
    let doc;
    try {
      if (raw.length > 5 * 1024 * 1024) throw failure();
      doc = JSON.parse(raw);
    } catch (_) {
      throw failure();
    }
    if (!doc || !valid(doc.state) || doc.checksum !== sha(JSON.stringify(doc.state))) {
      throw failure();
    }
    return doc.state;
  }

  /**
   * 读取并校验本地存储的账本状态（优先选取主文件或 pending 中最新 revision 的合法版本）
   * @returns {object|null} 合法状态对象或 null
   */
  read() {
    let chosen = null;
    for (const target of [this.filePath, `${this.filePath}.pending`]) {
      const state = this.readOne(target);
      if (state && (!chosen || state.revision > chosen.revision)) {
        chosen = state;
      }
    }
    return chosen;
  }

  /**
   * 原子化写入账本状态：写临时文件 -> fsync -> 覆盖重命名
   * @param {object} state - 待写入的账本状态
   */
  write(state) {
    const pending = `${this.filePath}.pending`;
    let fd;
    try {
      this.io.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fd = this.io.openSync(pending, 'w', 0o600);
      this.io.writeFileSync(fd, JSON.stringify({ state, checksum: sha(JSON.stringify(state)) }));
      this.io.fsyncSync(fd);
      this.io.closeSync(fd);
      fd = undefined;
      this.io.renameSync(pending, this.filePath);
    } catch (_) {
      throw failure();
    } finally {
      if (fd !== undefined) {
        try { this.io.closeSync(fd); } catch (_) {}
      }
    }
  }

  /**
   * 获取或初始化账本实例
   * @param {Function} LedgerClass - DeviceUsageLedger 类构造器
   * @returns {object} 账本实例
   */
  getLedger(LedgerClass) {
    if (!this.ledger) {
      const saved = this.read();
      this.ledger = new LedgerClass(saved || initial(), this.write.bind(this));
    }
    return this.ledger;
  }
}

module.exports = {
  DeviceLedgerStore,
  sha,
};
