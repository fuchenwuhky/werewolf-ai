/**
 * device-ledger.js — 设备级跨任务模型用量账本
 *
 * 与单局 RequestLedger 互补，负责：
 * - 聚合设备上发起的所有模型任务（决策、反思、复盘、连通性测试、并发探测、翻译与语音）；
 * - 明确区分是否计入对局内用量（inMatch）；
 * - 严密追踪用量来源（provider, estimated, partial, unknown），未返回用量的失败请求严格计为 unknownUsageRequests；
 * - 提供崩溃恢复机制，并在系统重启后恢复未决请求并标记为 uncertain。
 *
 * 记账口径（累加、去重、revision、原子写与失败关闭语义）不因拆分而改变：
 * - 模块级纯助手 resolveInMatch / createPendingRow / normalizeSettleStatus / outcomeKeyOf /
 *   normalizeExternalStatus / externalRequestFields / externalOutcomeFields / resolveExternalInMatch
 *   只做取值归一，不碰状态；
 * - 类内 _assertCanBegin / _commitBegin / _persistBeginOrRollback / _applyOutcome / _usageFor
 *   是把原方法体按原有先后次序切出的写入步骤，调用顺序与拆分前逐行一致。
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
 * 归一化"是否计入对局内用量"标记
 * 约定：调用方显式给出的布尔值优先；未给出（或给出非布尔）时沿用任务分类自身的默认口径。
 *
 * @param {*} inMatch - 调用方传入的标记
 * @param {string} cat - 已归一化的任务分类键
 * @returns {boolean} 最终计入标记
 */
function resolveInMatch(inMatch, cat) {
  return typeof inMatch === 'boolean' ? inMatch : (CATEGORIES[cat]?.inMatch ?? false);
}

/**
 * 构造一条在途（pending）请求行
 * 约定：行内记录分类、计入标记、对局标识（空值统一落为 null）与登记时刻，初始为未发送。
 *
 * @param {number} id - 已分配的请求 ID
 * @param {string} cat - 已归一化的任务分类键
 * @param {string} mod - 已归一化的模型名
 * @param {{inMatch: boolean, gameId: *}} meta - 归一化后的元数据
 * @returns {object} 待入队的在途请求行
 */
function createPendingRow(id, cat, mod, meta) {
  return {
    id,
    category: cat,
    inMatch: meta.inMatch,
    gameId: meta.gameId ? String(meta.gameId) : null,
    model: mod,
    at: Date.now(),
    status: 'pending',
    sent: false,
  };
}

/**
 * 归一化结算状态
 * 约定：未真正发出的预留一律记为 notSent；已发出的只接受成功／失败／取消三种，其余归为失败。
 *
 * @param {object} row - 已出队的在途请求行
 * @param {string} status - 调用方上报的状态
 * @returns {string} 最终状态
 */
function normalizeSettleStatus(row, status) {
  if (!row.sent) return 'notSent';
  return ['success', 'failed', 'cancelled'].includes(status) ? status : 'failed';
}

/**
 * 把最终状态映射为账本计数键
 * 约定：四种最终状态各对应一个计数键；未知状态兜底计入失败，避免静默丢账。
 *
 * @param {string} status - 最终状态
 * @returns {string} 计数键（succeeded／failed／cancelled／notSent）
 */
function outcomeKeyOf(status) {
  return { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[status] || 'failed';
}

/**
 * 归一化外部上报的结算状态
 * 约定：外部镜像的请求被视为已发出，因此只接受四种最终状态，其余一律按成功处理。
 *
 * @param {string} status - 外部上报的状态
 * @returns {string} 最终状态
 */
function normalizeExternalStatus(status) {
  return ['success', 'failed', 'cancelled', 'notSent'].includes(status) ? status : 'success';
}

/**
 * 归一化外部结算入参的请求侧字段（原签名的前五个）
 * 约定：缺省值只在字段为 undefined 时生效，显式 null 原样保留；
 * 之所以按"原签名前五个 / 后五个"切两段，是为了让属性读取次序、缺省值口径，
 * 以及缺参调用时的报错行为都与原实现逐字一致（两段合起来仍按原顺序读完全部字段）。
 *
 * @param {object} opts - 外部结算入参
 * @returns {{category: string, model: string, inMatch: *, gameId: *, status: string}} 归一化后的请求侧字段
 */
function externalRequestFields(opts) {
  const { category = 'decision', model = 'unknown', inMatch = true, gameId = null, status = 'success' } = opts;
  return { category, model, inMatch, gameId, status };
}

/**
 * 归一化外部结算入参的结果侧字段（原签名的后五个）
 * 约定：同上；at 与 endedAt 的缺省值按先后次序取值，保持"登记时刻不晚于结束时刻"的原有口径。
 *
 * @param {object} opts - 外部结算入参
 * @returns {{usage: *, httpStatus: *, errorCode: *, at: number, endedAt: number}} 归一化后的结果侧字段
 */
function externalOutcomeFields(opts) {
  const { usage = null, httpStatus = null, errorCode = null, at = Date.now(), endedAt = Date.now() } = opts;
  return { usage, httpStatus, errorCode, at, endedAt };
}

/**
 * 归一化外部结算的"是否计入对局"标记
 * 约定：显式布尔值优先，其余（含显式 null）一律按计入对局处理。
 *
 * @param {*} inMatch - 外部上报的标记
 * @returns {boolean} 最终计入标记
 */
function resolveExternalInMatch(inMatch) {
  return typeof inMatch === 'boolean' ? inMatch : true;
}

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
   * 准入校验：额度用尽或账本容量／计数器触顶时失败关闭
   * 约定：抛错即代表"一个模型请求都没有发出"，错误码区分额度用尽与账本不可用两种原因。
   *
   * @param {string} cat - 已归一化的任务分类键
   * @param {number} limit - 该分类的请求额度（0 表示不限）
   */
  _assertCanBegin(cat, limit) {
    if (limit > 0 && this.state.byCategory[cat].requests >= limit) {
      throw failure('LLM_TASK_CALL_LIMIT');
    }
    if (this.state.pending.length >= PENDING_LIMIT || this.state.totalRequests >= Number.MAX_SAFE_INTEGER) {
      throw failure();
    }
  }

  /**
   * 把新预留写入账本：入队、推进 revision 并累计分类／模型请求数
   *
   * @param {object} row - 待入队的在途请求行
   * @param {string} cat - 已归一化的任务分类键
   * @param {string} mod - 已归一化的模型名
   */
  _commitBegin(row, cat, mod) {
    this.state.pending.push(row);
    this.state.revision++;
    this.state.byCategory[cat].requests++;
    this.state.byModel[mod].requests++;
  }

  /**
   * 持久化新预留；写入失败时把该预留按未发送结算后再把错误抛给调用方
   * 约定：失败关闭——写盘失败绝不留一条"看似已占用额度"的悬空预留。
   *
   * @param {number} id - 已分配的请求 ID
   */
  _persistBeginOrRollback(id) {
    try {
      this.persist();
    } catch (err) {
      this.settle(id, { status: 'notSent' });
      throw err;
    }
  }

  /**
   * 累计一次结算结果：全局、分类、模型三处计数同步推进并递增 revision
   *
   * @param {string} cat - 已归一化的任务分类键
   * @param {string} mod - 已归一化的模型名
   * @param {string} outcomeKey - 结果计数键
   */
  _applyOutcome(cat, mod, outcomeKey) {
    this.state[outcomeKey]++;
    this.state.byCategory[cat][outcomeKey]++;
    this.state.byModel[mod][outcomeKey]++;
    this.state.revision++;
  }

  /**
   * 归集一次结算的 Token 用量
   * 约定：只有真正发出过的请求才计用量；未发出的预留恒为"无用量"（来源 none + 全零），
   * 因此失败关闭不会凭空产生费用。
   *
   * @param {object} row - 已出队的在途请求行
   * @param {string} cat - 已归一化的任务分类键
   * @param {string} mod - 已归一化的模型名
   * @param {object|null} usage - 原始用量数据
   * @returns {{usageValues: object, usageSource: string}} 用量明细与来源
   */
  _usageFor(row, cat, mod, usage) {
    if (!row.sent) return { usageValues: emptyTokens(), usageSource: 'none' };
    return accumulateTokens(this.state, this.state.byCategory[cat], this.state.byModel[mod], usage);
  }

  /**
   * 开始登记新请求并预分配槽位
   * @param {object} [opts]
   * @returns {number} 分配的请求 ID
   */
  begin({ category = 'decision', model = 'unknown', inMatch = null, gameId = null, limit = 0 } = {}) {
    const { cat, mod } = this._ensureBucket(category, model);
    const resolvedInMatch = resolveInMatch(inMatch, cat);
    this._assertCanBegin(cat, limit);

    const id = ++this.state.totalRequests;
    const row = createPendingRow(id, cat, mod, { inMatch: resolvedInMatch, gameId });
    this._commitBegin(row, cat, mod);
    this._persistBeginOrRollback(id);
    return id;
  }

  /**
   * 标记请求已被网络层实际发送
   * @param {number} id - 请求 ID
   */
  sent(id) {
    // 只在仍未结算的在途行里查找：同一预留重复标记不重复计数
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
    // 未登记的预留直接忽略：结算必须幂等，重复结算不重复记账
    const index = this.state.pending.findIndex(row => row.id === id);
    if (index < 0) return;
    const [row] = this.state.pending.splice(index, 1);
    const { cat, mod } = this._ensureBucket(row.category, row.model);

    const finalStatus = normalizeSettleStatus(row, status);
    this._applyOutcome(cat, mod, outcomeKeyOf(finalStatus));

    const { usageValues, usageSource } = this._usageFor(row, cat, mod, usage);
    const record = createSettledRecord(row, {
      status: finalStatus,
      sent: row.sent,
      usageSource,
      usage: usageValues,
      httpStatus,
      errorCode,
    });
    recordSettlementHistory(this.state, record);
    try { this.persist(); } catch (_) {}
  }

  /**
   * 镜像外部产生的对局内用量记录
   * 约定：外部记录视为已发送，因此同时计入请求数与发送数；写入失败只影响落盘状态，不回滚内存账。
   * 入参字段与缺省口径与旧签名一致（分类、模型、计入标记、对局、状态、用量、HTTP 状态、错误码、起止时刻）。
   *
   * @param {object} opts - 外部结算入参
   */
  recordExternalSettlement(opts) {
    const input = externalRequestFields(opts);
    const outcome = externalOutcomeFields(opts);
    const { cat, mod } = this._ensureBucket(input.category, input.model);

    const id = ++this.state.totalRequests;
    this.state.sentRequests++;
    this.state.byCategory[cat].requests++;
    this.state.byCategory[cat].sentRequests++;
    this.state.byModel[mod].requests++;
    this.state.byModel[mod].sentRequests++;

    const normStatus = normalizeExternalStatus(input.status);
    this._applyOutcome(cat, mod, outcomeKeyOf(normStatus));

    const { usageValues, usageSource } = accumulateTokens(this.state, this.state.byCategory[cat], this.state.byModel[mod], outcome.usage);
    const recordMeta = {
      id,
      category: cat,
      inMatch: resolveExternalInMatch(input.inMatch),
      gameId: input.gameId ? String(input.gameId) : null,
      model: mod,
      at: outcome.at,
    };
    const record = createSettledRecord(recordMeta, {
      status: normStatus,
      sent: true,
      usageSource,
      usage: usageValues,
      httpStatus: outcome.httpStatus,
      errorCode: outcome.errorCode,
      endedAt: outcome.endedAt,
    });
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
    // 单次调用的元数据优先，缺项回落到本包装器的默认元数据；额度只由外层配置决定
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
    // 转发"已发送"标记：未登记或已结算的预留由账本自行忽略
    sent(id) {
      deviceLedger.sent(id);
    },
    // 转发结算结果：最终状态由账本按自身在途状态判定，包装器不加工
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
