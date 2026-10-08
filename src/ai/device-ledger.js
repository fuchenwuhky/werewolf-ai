/**
 * device-ledger.js — 设备级跨任务模型用量账本
 *
 * 与单局 RequestLedger 互补，负责：
 * - 聚合设备上发起的所有模型任务（决策、反思、复盘、连通性测试、并发探测、翻译与语音）；
 * - 明确区分是否计入对局内用量（inMatch）；
 * - 严密追踪用量来源（provider, estimated, partial, unknown），未返回用量的失败请求严格计为 unknownUsageRequests；
 * - 提供崩溃恢复机制，并在系统重启后恢复未决请求并标记为 uncertain。
 */
'use strict';

const {
  CATEGORIES,
  RECENT_LIMIT,
  PENDING_LIMIT,
  emptyTokens,
  failure,
  emptyCategoryStats,
  emptyModelStats,
  initial,
  valid,
  accumulateTokens,
  recoverPendingRequests,
  createSettledRecord,
  recordSettlementHistory,
} = require('./device-ledger-state');

const {
  DeviceLedgerStore: BaseDeviceLedgerStore,
} = require('./device-ledger-store');

/**
 * 设备级请求用量账本核心类
 */
class DeviceUsageLedger {
  /**
   * @param {object} [state] - 初始账本状态
   * @param {Function|null} [save] - 持久化回调函数
   */
  constructor(state = initial(), save = null) {
    if (!valid(state)) throw failure();
    this.state = structuredClone(state);
    this.save = save;

    // 崩溃恢复：将未决的在途请求转换为 uncertain 记录
    if (this.state.pending.length > 0) {
      recoverPendingRequests(this.state);
      if (this.save) this.state.storageStatus = 'pending';
    }
  }

  /**
   * 保存当前账本状态至持久化介质
   */
  persist() {
    if (!this.save) return;
    const next = { ...this.state, storageStatus: 'ready' };
    try {
      this.save(next);
      this.state.storageStatus = 'ready';
    } catch (_) {
      this.state.storageStatus = 'pending';
      throw failure();
    }
  }

  /**
   * 确保分类桶与模型桶已初始化
   * @param {string} category - 任务分类
   * @param {string} model - 模型名称
   * @returns {{cat: string, mod: string}}
   */
  _ensureBucket(category, model) {
    const cat = CATEGORIES[category] ? category : 'decision';
    if (!this.state.byCategory[cat]) {
      this.state.byCategory[cat] = emptyCategoryStats(cat);
    }
    const mod = String(model || 'unknown').trim() || 'unknown';
    if (!this.state.byModel[mod]) {
      this.state.byModel[mod] = emptyModelStats();
    }
    return { cat, mod };
  }

  /**
   * 开始登记新请求并预分配槽位
   * @param {object} [opts]
   * @returns {number} 分配的请求 ID
   */
  begin({ category = 'decision', model = 'unknown', inMatch = null, gameId = null, limit = 0 } = {}) {
    const { cat, mod } = this._ensureBucket(category, model);
    const resolvedInMatch = typeof inMatch === 'boolean' ? inMatch : (CATEGORIES[cat]?.inMatch ?? false);

    if (limit > 0 && this.state.byCategory[cat].requests >= limit) {
      throw failure('LLM_TASK_CALL_LIMIT');
    }
    if (this.state.pending.length >= PENDING_LIMIT || this.state.totalRequests >= Number.MAX_SAFE_INTEGER) {
      throw failure();
    }

    const id = ++this.state.totalRequests;
    const row = {
      id,
      category: cat,
      inMatch: resolvedInMatch,
      gameId: gameId ? String(gameId) : null,
      model: mod,
      at: Date.now(),
      status: 'pending',
      sent: false,
    };

    this.state.pending.push(row);
    this.state.revision++;
    this.state.byCategory[cat].requests++;
    this.state.byModel[mod].requests++;

    try {
      this.persist();
    } catch (err) {
      this.settle(id, { status: 'notSent' });
      throw err;
    }
    return id;
  }

  /**
   * 标记请求已被网络层实际发送
   * @param {number} id - 请求 ID
   */
  sent(id) {
    const row = this.state.pending.find(item => item.id === id);
    if (row && !row.sent) {
      row.sent = true;
      this.state.sentRequests++;
      const { cat, mod } = this._ensureBucket(row.category, row.model);
      this.state.byCategory[cat].sentRequests++;
      this.state.byModel[mod].sentRequests++;
    }
  }

  /**
   * 结算在途请求并记录 Token 用量
   * @param {number} id - 请求 ID
   * @param {object} [opts] - 结果属性
   */
  settle(id, { status = 'failed', usage = null, httpStatus = null, errorCode = null } = {}) {
    const index = this.state.pending.findIndex(row => row.id === id);
    if (index < 0) return;
    const [row] = this.state.pending.splice(index, 1);
    const { cat, mod } = this._ensureBucket(row.category, row.model);

    status = row.sent
      ? (['success', 'failed', 'cancelled'].includes(status) ? status : 'failed')
      : 'notSent';

    const outcomeKey = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[status] || 'failed';
    this.state[outcomeKey]++;
    this.state.byCategory[cat][outcomeKey]++;
    this.state.byModel[mod][outcomeKey]++;
    this.state.revision++;

    let usageSource = 'none';
    let usageValues = emptyTokens();

    if (row.sent) {
      const acc = accumulateTokens(this.state, this.state.byCategory[cat], this.state.byModel[mod], usage);
      usageValues = acc.usageValues;
      usageSource = acc.usageSource;
    }

    const record = createSettledRecord(row, status, row.sent, usageSource, usageValues, httpStatus, errorCode);
    recordSettlementHistory(this.state, record);
    try { this.persist(); } catch (_) {}
  }

  /**
   * 镜像外部产生的对局内用量记录
   * @param {object} opts
   */
  recordExternalSettlement({
    category = 'decision', model = 'unknown', inMatch = true, gameId = null,
    status = 'success', usage = null, httpStatus = null, errorCode = null,
    at = Date.now(), endedAt = Date.now(),
  }) {
    const { cat, mod } = this._ensureBucket(category, model);
    const id = ++this.state.totalRequests;
    this.state.sentRequests++;
    this.state.byCategory[cat].requests++;
    this.state.byCategory[cat].sentRequests++;
    this.state.byModel[mod].requests++;
    this.state.byModel[mod].sentRequests++;

    const normStatus = ['success', 'failed', 'cancelled', 'notSent'].includes(status) ? status : 'success';
    const outcomeKey = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[normStatus];
    this.state[outcomeKey]++;
    this.state.byCategory[cat][outcomeKey]++;
    this.state.byModel[mod][outcomeKey]++;
    this.state.revision++;

    const { usageValues, usageSource } = accumulateTokens(this.state, this.state.byCategory[cat], this.state.byModel[mod], usage);
    const meta = { id, category: cat, inMatch: typeof inMatch === 'boolean' ? inMatch : true, gameId: gameId ? String(gameId) : null, model: mod, at };
    const record = createSettledRecord(meta, normStatus, true, usageSource, usageValues, httpStatus, errorCode, endedAt);
    recordSettlementHistory(this.state, record);
    try { this.persist(); } catch (_) {}
  }

  /**
   * 重置账本状态为全空
   */
  reset() {
    this.state = initial();
    try { this.persist(); } catch (_) {}
  }

  /**
   * 导出账本当前状态深拷贝
   * @returns {object}
   */
  snapshot() {
    return structuredClone(this.state);
  }
}

/**
 * 继承持久化类并注入默认构造器
 */
class DeviceLedgerStore extends BaseDeviceLedgerStore {
  /**
   * 获取或创建账本实例
   * @returns {DeviceUsageLedger}
   */
  getLedger() {
    return super.getLedger(DeviceUsageLedger);
  }
}

/**
 * 构造设备账本的薄记包装器
 * @param {DeviceUsageLedger} deviceLedger - 账本实例
 * @param {object} [defaultMeta] - 默认元数据
 * @returns {object}
 */
function accountingForDevice(deviceLedger, { category = 'decision', model = 'unknown', inMatch = null, gameId = null, limit = 0 } = {}) {
  return {
    begin(meta = {}) {
      return deviceLedger.begin({
        category: meta.category || category,
        model: meta.model || model,
        inMatch: meta.inMatch ?? inMatch,
        gameId: meta.gameId || gameId,
        limit,
        ...meta,
      });
    },
    sent(id) {
      deviceLedger.sent(id);
    },
    settle(id, result) {
      deviceLedger.settle(id, result);
    },
  };
}

module.exports = {
  DeviceUsageLedger,
  DeviceLedgerStore,
  accountingForDevice,
  CATEGORIES,
  initial,
  valid,
  RECENT_LIMIT,
  failure,
};
