/**
 * @file game-review-helpers.js - 复盘作业核验、展示层装饰与数据投影辅助工具
 * @description 提取局终点评的作业校验、展示层别名副本包装及综合投影逻辑。
 */
'use strict';

const { projectReview } = require('../../../../reviews/display');
const { sourceHash: reviewSourceHash, fail: reviewFailure } = require('../../../../reviews/jobs');
const ReviewDisplays = require('../../../../reviews/display-copy');
const { ruleReview, ruleDisplayTexts } = require('../../../../ai/agent/persona/coach');

/**
 * 读取并核验对局关联的点评作业
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} game 对局实例
 * @param {object[]} [events=game.events] 事件列表
 * @returns {object|null} 校验通过的点评作业
 */
function readReviewJob(api, pid, game, events = game.events) {
  const job = api.reviewJobs.read(game.id);
  if (!job) return null;
  if (job.ownerProfileId !== pid || job.sourceHash !== reviewSourceHash(game, events)) {
    throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  }
  return job;
}

/**
 * 包装并附加展示层翻译或别名副本
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object|null} review 点评数据
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @returns {object|null} 增强后的点评数据
 */
function withReviewDisplay(api, review, pid, gid) {
  if (review?.status !== 'done' || !pid) return review;
  try {
    return ReviewDisplays.apply(review, api.reviewDisplays.get(pid, gid));
  } catch (_) {
    return { ...review, displayCopy: null, displayCopyStatus: 'unavailable', displayCopyError: 'REVIEW_DISPLAY_STORAGE_FAILED' };
  }
}

/**
 * 选出"当前有效的点评任务记录"并核对来源是否仍匹配。
 *
 * 优先用内存里的实时任务（仅当它属于本进程的这一次运行），否则读磁盘记录。
 * 来源核对失败一律 409 失败关闭：任务不属于本档案、或它的原文摘要与当前存档算出来的不一致，
 * 都说明这份点评不能代表当前这一局（存档在点评之后被改过），必须拒绝而不是照旧返回。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object|null} live 内存实时 Entry
 * @param {string} pid 档案 UUID
 * @param {object} source 数据源
 * @returns {object|undefined} 点评任务记录
 * @throws {Error} 来源不匹配时抛 409
 */
function pickReviewJob(api, live, pid, source) {
  const job =
    live?.reviewJob?.runtimeId === api.reviewRuntimeId
      ? live.reviewJob
      : readReviewJob(api, pid, source.game, source.events);
  if (job && (job.ownerProfileId !== pid || job.sourceHash !== reviewSourceHash(source.game, source.events))) {
    throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  }
  return job;
}

/**
 * 组装"上一次运行被中断"的投影（任务仍在跑，但属于另一次进程运行）。
 *
 * `mayHaveCharged: true` 是刻意的：那次请求可能已经产生费用，必须如实告知，
 * 而不是假装什么都没发生（否则用户会重复付费）。
 *
 * @param {object} job 点评任务记录
 * @param {Function} project 投影函数
 * @param {object} source 数据源
 * @returns {object} 中断态投影
 */
function interruptedFromJob(job, project, source) {
  return {
    status: 'interrupted',
    seat: job.seat,
    at: job.at,
    contentLocale: job.contentLocale,
    requestId: job.requestId,
    mayHaveCharged: true,
    previousReview: source.savedReview?.status === 'done' ? project(source.savedReview) : null,
  };
}

/**
 * 组装"存档里留着一条 running、但没有内存对局"的中断投影。
 *
 * 与 `interruptedFromJob` 的差别：这里没有任务记录可依据，字段从存档与对局补默认值；
 * `mayHaveCharged` 取决于是否为 Mock 局（Mock 不调用模型，不会产生费用）。
 *
 * @param {object} source 数据源
 * @returns {object} 中断态投影
 */
function interruptedFromSaved(source) {
  return {
    status: 'interrupted',
    seat: source.savedReview.seat || null,
    at: source.savedReview.at || null,
    contentLocale: source.game.contentLocale || 'zh-CN',
    mayHaveCharged: !source.mock,
  };
}

/**
 * 任务是否已结束、且内存里**没有**"另一次更新的运行"在说话。
 *
 * 若内存里正跑着一次不同的请求（requestId 不同），应当让内存那次的结果优先，
 * 而不是用磁盘上这条旧记录覆盖用户刚看到的状态。
 *
 * @param {object} job 点评任务记录
 * @param {object|null} live 内存实时 Entry
 * @returns {boolean} 是否应当采用该任务记录
 */
function jobSettledWithoutNewerRun(job, live) {
  if (job.status === 'running') return false;
  const newerRunInMemory = live?.review?.status === 'running' && live.reviewJob?.requestId !== job.requestId;
  return !newerRunInMemory;
}

/**
 * 标注这次投影的持久化来源：与存档内容完全一致就沿用存档的来源，否则标为 `recovery`。
 *
 * `failed` 永不沿用：那表示上一次落盘失败，即使内容碰巧相同也不能声称已持久化。
 *
 * @param {object} source 数据源
 * @param {object} job 点评任务记录
 * @returns {string} 持久化来源
 */
function persistenceOf(source, job) {
  const inArchive = source.savedReview?.status === job.status && source.savedReview.text === job.review.text;
  return inArchive && source.persistence !== 'failed' ? source.persistence : 'recovery';
}

/**
 * 该任务是否属于"另一次进程运行"：仍在跑，但 runtimeId 不是当前这一次。
 *
 * @param {object} job 点评任务记录
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {boolean} 是否为上一次运行遗留的进行中任务
 */
function isForeignRunningJob(job, api) {
  return job?.status === 'running' && job.runtimeId !== api.reviewRuntimeId;
}

/**
 * 是否为"孤儿 running"：没有内存对局，存档里却停着一条 running。
 *
 * @param {object|null} live 内存实时 Entry
 * @param {object} source 数据源
 * @returns {boolean} 是否为孤儿 running
 */
function isOrphanRunningSaved(live, source) {
  return !live && source.savedReview?.status === 'running';
}

/**
 * 读第 5 个位置参数（是否附加展示层副本）。
 *
 * 单独成函数是为了让 `resolvedReview` 的判定链保持线性；
 * 语义等价于原默认参数：未传或显式传 undefined 都视为 true。
 *
 * @param {IArguments} args 调用实参
 * @returns {boolean} 是否附加展示层副本
 */
function withDisplayOf(args) {
  return args[4] === undefined ? true : args[4];
}

/**
 * 统一解析并投影当前对局的最佳可用点评结果
 *
 * 第 5 个位置参数（是否附加展示层副本）由**其它文件按位置传入**，因此用 `arguments[4]` 读取，
 * 以保持位置契约不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} source 数据源
 * @param {string} pid 档案 UUID
 * @param {object|null} [live=null] 内存实时 Entry
 * @returns {object} 点评投影结果
 */
function resolvedReview(api, source, pid, live = null) {
  const withDisplay = withDisplayOf(arguments);
  // 投影：先做只读投影，再按需附加展示层副本
  const project = (review, scope = source) => {
    const out = projectReview(review, scope);
    return withDisplay ? withReviewDisplay(api, out, pid, source.game.id) : out;
  };
  const job = pickReviewJob(api, live, pid, source);
  // 任务属于另一次进程运行：报告"被中断"而不是当成没有点评
  if (isForeignRunningJob(job, api)) return interruptedFromJob(job, project, source);
  // 任务已结束且没有更新的运行在内存里：采用它，并标注持久化来源
  if (job && jobSettledWithoutNewerRun(job, live)) {
    return project(job.review, { ...source, persistence: persistenceOf(source, job) });
  }
  // 没有内存对局、存档却停在 running：同样按中断处理
  if (isOrphanRunningSaved(live, source)) return interruptedFromSaved(source);
  return project(source.savedReview);
}

/**
 * 组装 Mock 局的规则点评记录体。
 *
 * Mock 局不调用模型，因此 `ms: 0`、`fallbackReasonCode: 'mock'`，
 * 并给出对应语言的说明——让用户知道这条点评是规则生成、不是模型写的。
 *
 * @param {object} facts 点评事实数据
 * @param {object} game 对局
 * @param {number} seat 座位号
 * @returns {object} 点评记录体
 */
function mockReviewRecord(facts, game, seat) {
  return {
    status: 'done',
    mode: 'rule',
    text: ruleReview(facts, game),
    seat,
    at: Date.now(),
    ms: 0,
    contentLocale: game.contentLocale,
    displayTexts: ruleDisplayTexts(facts, game),
    fallbackReasonCode: 'mock',
    fallbackReason:
      game.contentLocale === 'en-US'
        ? 'This is a Mock practice match. No model was called; the review is rule-based.'
        : '本局是 Mock 试玩（不调用 API），因此只给规则点评',
  };
}

/**
 * 处理 Mock 局快速规则点评
 *
 * 第 5 个位置参数（座位号）由**其它文件按位置传入**，因此用 `arguments[4]` 读取以保持位置契约。
 * 落盘失败返回 503 且 `persistence: 'failed'`：点评已生成但没保存，必须让调用方知道，
 * 否则用户刷新后就找不到它了。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} facts 点评事实数据
 * @returns {Promise<object>} HTTP 响应
 */
async function executeMockReview(api, res, entry, facts) {
  const seat = arguments[4];
  const { game } = entry;
  api._setReview(entry, mockReviewRecord(facts, game, seat));
  if (!(await api._persistReview(entry))) {
    return api.json(res, 503, { ok: false, status: 'done', errorCode: 'REVIEW_SAVE_FAILED', persistence: 'failed' });
  }
  return api.json(res, 200, { ok: true, status: 'done', mode: 'rule' });
}

module.exports = {
  readReviewJob,
  withReviewDisplay,
  resolvedReview,
  executeMockReview,
};

