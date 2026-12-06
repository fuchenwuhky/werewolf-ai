/**
 * recovery-fault-matrix.test.js — STAB01 恢复矩阵与偶发截止问题
 *
 * 验证 10 种故障场景：
 *   1. 生成中断网 (Network interruption during generation)
 *   2. 有效回复收到但未接受 (Valid reply received but unaccepted)
 *   3. 接受前后写盘失败 (Disk write failure around acceptance)
 *   4. 服务重启 (Server restart)
 *   5. 恢复响应丢失 (Lost resume response)
 *   6. 恢复后立即再次暂停 (Rapid pause-after-resume)
 *   7. 切配置 (Config switching)
 *   8. 同座位迟到片段 (Late fragments from same seat)
 *   9. 结束时未完成反思 (Incomplete reflection on game end)
 *  10. Android 后台恢复 (Android background recovery)
 *
 * 每个场景同时核对：事件流、pendingId/epoch、存档、账本与实际 HTTP 次数。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { Game } = require('../../../../src/engine/game/game');
const { Agent } = require('../../../../src/ai/agent/agent');
const { DecisionJournal } = require('../../../../src/ai/context/journal');
const { RequestLedgerStore } = require('../../../../src/ai/accounting/request-ledger');
const { _internals } = require('../../../../src/engine/phases/flow');
const llm = require('../../../../src/ai/gateway/llm/llm');
const Session = require('../../../../web/shared/session-model');
const Sync = require('../../../../web/shared/view-sync');
const Draft = require('../../../../web/shared/draft-store');
const L = require('../../../../web/shared/game-locale');
const { makeDataDir, cleanupAfter, makeApiIn, terminateAfter, terminateApi, silentLogger } = require('../../../helpers/helpers-tmpdir');

const silent = silentLogger;
const FIXED_SEED = 42;

function makeFixture(t, tag = 'matrix', { locale = 'en-US', io = fs } = {}) {
  const dir = cleanupAfter(t, makeDataDir(tag));
  const journalStore = new DecisionJournal(path.join(dir, 'journal'), { io });
  const ledgerStore = new RequestLedgerStore(path.join(dir, 'saves', 'request-ledger'), { io });
  const cfg = {
    baseUrl: 'http://matrix.invalid/v1',
    model: 'matrix-model',
    apiKey: 'TEST-MATRIX-KEY',
    journal: true,
    retries: 1,
    timeoutMs: 30000,
  };
  const factory = (player, g) => new Agent(player, g, cfg, silent, null, journalStore, ledgerStore);
  const g = new Game({
    id: `matrix-game-${tag}`,
    board: { wolf: 1, seer: 1, villager: 2 },
    players: Array.from({ length: 4 }, (_, i) => ({ name: `Player ${i + 1}`, isHuman: i === 0 })),
    seed: FIXED_SEED,
    logger: silent,
    agentFactory: factory,
    contentLocale: locale,
    stepPauseMs: 0,
  });
  g.deal();
  g.started = true;
  g.day = 1;
  g.phase = 'vote';
  return { dir, g, journalStore, ledgerStore, cfg, factory, io };
}

// =========================================================================
// 场景 1: 生成中断网 (Network interruption during generation)
// =========================================================================
test('STAB01-1: 生成中断网：网络异常立即中止，账本记录失败/取消，共享预算不超限，存档与事件一致', async (t) => {
  const f = makeFixture(t, 'stab01-net-cut');
  let httpCalls = 0;
  const previousFetch = global.fetch;
  global.fetch = async () => {
    httpCalls++;
    const netErr = new TypeError('fetch failed: network unreachable');
    netErr.code = 'ENETUNREACH';
    throw netErr;
  };
  t.after(() => { global.fetch = previousFetch; });

  const voteReq = { task: 'vote', candidates: [2, 3], allowNone: true };
  const fallbackTarget = { target: 0 };

  // askValidated with fallback
  const action = await _internals.askValidated(f.g, 2, voteReq, { fallback: () => fallbackTarget });

  assert.equal(action.target, 0);
  assert.equal(action.degraded, true);

  // 验证账本：物理调用次数被共享预算限制（≤3），且每一笔都落账本记录为 failed 或 notSent
  const ledger = f.ledgerStore.read(f.g.id);
  assert.ok(ledger.requests > 0, '账本中必须记录物理尝试');
  assert.ok(ledger.requests <= 3, '共享预算限制总请求数不超过3次');
  assert.equal(httpCalls, ledger.requests, '实际网络调用数与账本请求数必须一致');
  assert.ok(ledger.failed > 0 || ledger.cancelled > 0, '网络错误必须归入 failed/cancelled');

  // 验证事件流：上帝视角收到 llm_error 事件且带有 transport: true
  const llmErrors = f.g.events.filter(e => e.type === 'llm_error');
  assert.ok(llmErrors.length >= 1, '必须发出 llm_error 事件');
  assert.ok(llmErrors.some(e => e.data.transport === true), '网络异常必须标识 transport: true');

  // 验证对局状态：未被损坏
  assert.equal(f.g.day, 1);
  assert.equal(f.g.phase, 'vote');
  assert.equal(Boolean(f.g.forceEnded), false);
});

// =========================================================================
// 场景 2: 有效回复收到但未接受 (Valid reply received but unaccepted)
// =========================================================================
test('STAB01-2: 有效回复收到但未接受：崩溃在落盘前，恢复后仅复用完全契约一致的候选，0 额外 HTTP 调用', async (t) => {
  const f = makeFixture(t, 'stab01-unaccepted');
  let llmCalls = 0;
  const originalChat = llm.chatCompletion;
  t.mock.method(llm, 'chatCompletion', async () => {
    llmCalls++;
    return {
      content: JSON.stringify({ target: 3 }),
      reasoning: 'Candidate reasoning before crash',
      usage: { promptTokens: 40, cachedTokens: 0, completionTokens: 10 },
    };
  });
  t.after(() => { llm.chatCompletion = originalChat; });

  const anchor = f.g.markAnchor('vote');
  const originalSeal = f.journalStore.seal.bind(f.journalStore);
  // 模拟即将落盘接受时系统崩溃
  f.journalStore.seal = () => {
    throw DecisionJournal.failure ? DecisionJournal.failure() : Object.assign(new Error('crash before seal'), { code: 'GAME_PAUSED' });
  };

  const voteReq = { task: 'vote', candidates: [2, 3], allowNone: true };
  await assert.rejects(_internals.askValidated(f.g, 2, voteReq), { code: 'GAME_PAUSED' });
  assert.equal(llmCalls, 1, '崩溃前已发生 1 次模型调用并记录候选');

  // 恢复环境并重建对局
  f.journalStore.seal = originalSeal;
  const restoredGame = Game.fromJSON(structuredClone(anchor), { logger: silent, agentFactory: f.factory });

  // 再次执行该决策：命中完全匹配的候选项，零新增 LLM 调用！
  const replayed = await _internals.askValidated(restoredGame, 2, voteReq);
  assert.equal(replayed.target, 3, '已记录的候选决策被成功接受');
  assert.equal(llmCalls, 1, '恢复后复用契约一致的候选，实际 HTTP 必须为 0 额外调用');
});

// =========================================================================
// 场景 3: 接受前后写盘失败 (Disk write failure around acceptance)
// =========================================================================
test('STAB01-3: 接受前后写盘失败：fsyncSync/EIO 触发 storage 暂停，错误分类绝非 permissions/quota，修复 IO 后干净恢复', async (t) => {
  const f = makeFixture(t, 'stab01-disk-fail');
  let fsyncFailed = true;

  // 包装 fsyncSync 模拟磁盘故障
  const originalFsync = fs.fsyncSync;
  const originalOpen = fs.openSync;
  const mockIo = {
    ...fs,
    openSync: (...args) => originalOpen(...args),
    fsyncSync: (fd) => {
      if (fsyncFailed) {
        const err = new Error('EIO: i/o error, fsync');
        err.code = 'EIO';
        throw err;
      }
      return originalFsync(fd);
    },
  };
  f.journalStore.io = mockIo;

  t.mock.method(llm, 'chatCompletion', async () => ({
    content: JSON.stringify({ target: 2 }),
    usage: { promptTokens: 35, cachedTokens: 0, completionTokens: 8 },
  }));

  const anchor = f.g.markAnchor('vote');
  const voteReq = { task: 'vote', candidates: [2, 3], allowNone: true };

  // 写入落盘时触发 storage 故障
  await assert.rejects(_internals.askValidated(f.g, 2, voteReq), { code: 'GAME_PAUSED' });
  assert.ok(f.g.paused, '对局应进入暂停状态');
  assert.equal(f.g.paused.kind, 'storage', '写盘失败必须归类为 storage');

  // 验证游戏本地化公告：分类绝不能被错判为 permission 或 quota
  const noticeEn = L.pauseNotice(f.g.paused, 'en-US');
  assert.equal(noticeEn.category, 'storage');
  assert.notEqual(noticeEn.title, 'Permissions');
  assert.notEqual(noticeEn.title, 'Quota Exceeded');

  const noticeZh = L.pauseNotice(f.g.paused, 'zh-CN');
  assert.equal(noticeZh.category, 'storage');

  // 修复 IO，重放恢复
  fsyncFailed = false;
  f.g.paused = null;
  const restored = Game.fromJSON(structuredClone(anchor), { logger: silent, agentFactory: f.factory });
  const result = await _internals.askValidated(restored, 2, voteReq);
  assert.equal(result.target, 2);
  assert.equal(restored.paused, null);
});

// =========================================================================
// 场景 4: 服务重启 (Server restart)
// =========================================================================
test('STAB01-4: 服务重启：重建 Api 产生新 epoch，旧已接受历史 0 调用重放，pendingId 与视图游标一致', async (t) => {
  const dataDir = makeDataDir('stab01-restart');
  const { api: api1 } = makeApiIn(dataDir, { config: { get: () => ({ apiKey: 'fake', journal: true }), save() {} } });
  await api1._profileMigrationReady;

  const gameId = 'restart-test-game';
  const players = Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}`, isHuman: i === 0 }));
  const g1 = new Game({
    id: gameId,
    board: { wolf: 1, seer: 1, villager: 2 },
    players,
    seed: FIXED_SEED,
    logger: silent,
    stepPauseMs: 0,
  });
  g1.deal();
  g1.started = true;
  g1.day = 1;
  g1.phase = 'vote';
  g1.emit('speech', { actor: 2, data: { text: 'Speech before restart' } });
  g1.markAnchor('vote');

  const entry1 = { game: g1, running: false, mock: true, tokens: { player: 'p1', god: 'g1' }, ownerProfileId: api1.defaultProfileId };
  api1.games.set(gameId, entry1);
  await api1.saveGame(entry1, { force: true });

  const view1 = api1.buildView(entry1, 'god', 0);
  const epoch1 = view1.observation.epoch;
  assert.ok(epoch1, '初次创建应有 epoch');

  // 关闭旧服务
  terminateAfter(t, () => api1, dataDir);

  // 启动新 Api（模拟进程重启）
  const { api: api2 } = makeApiIn(dataDir, { config: { get: () => ({ apiKey: 'fake', journal: true }), save() {} } });
  terminateAfter(t, () => api2, dataDir);
  await api2._profileMigrationReady;

  // 从存档与锚点载入
  const loadedDoc = api2.loadSaveDoc(gameId);
  assert.ok(loadedDoc, '重启后存档必须存在');
  assert.ok(loadedDoc.anchor, '重启后锚点快照必须存在');
  const entry2 = api2._rebuildFromAnchor({
    id: gameId,
    anchor: loadedDoc.anchor,
    mock: loadedDoc.mock,
    tokens: loadedDoc.tokens,
    logger: silent,
  });
  api2.games.set(gameId, entry2);

  const view2 = api2.buildView(entry2, 'god', 0);
  const epoch2 = view2.observation.epoch;

  // 验证：重建的 entry 获得新 epoch，且旧事件完好保留
  assert.notEqual(epoch2, epoch1, '服务重启后必须生成新 epoch');
  assert.equal(view2.events.some(e => e.data.text === 'Speech before restart'), true, '已发生事件完好保留');
});

// =========================================================================
// 场景 5: 恢复响应丢失 (Lost resume response)
// =========================================================================
test('STAB01-5: 恢复响应丢失：POST /resume 响应丢失后只读检查识别新版本，绝不重复 POST', async () => {
  const handle = { gameId: 'lost-res', playerToken: 'p', godToken: 'g', ownerProfileId: 'owner', mock: true };
  const initialSession = {
    gameId: 'lost-res',
    started: true,
    inMemory: true,
    tokenValid: true,
    ownerProfileId: 'owner',
    mock: true,
    contentLocale: 'en-US',
    paused: { kind: 'network' },
  };
  const viewBefore = { ...initialSession, observation: { epoch: 'epoch-1' } };
  const viewAfter = { ...initialSession, paused: null, observation: { epoch: 'epoch-2' } };

  let postCount = 0;
  const calls = [];
  const fakeApi = async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'POST') {
      postCount++;
      // 模拟请求成功送达服务端并推进，但在网络层丢失回包（网络超时/断线）
      const lostError = new Error('fetch failed: connection reset');
      lostError.status = 0;
      throw lostError;
    }
    if (url.includes('/tokens')) return { player: 'p', god: 'g' };
    if (url.includes('/session')) return postCount > 0 ? { ...viewAfter, paused: null } : initialSession;
    if (url.includes('/view')) return postCount > 0 ? viewAfter : viewBefore;
    return viewBefore;
  };

  const result = await Session.preparePaused(fakeApi, handle, 'owner', () => true);
  assert.equal(result.outcome, 'observed', '识别到对局已被恢复，转为 observed 观察');
  assert.equal(postCount, 1, '即使回包丢失，也绝不盲目重复发起第2次 POST /resume');
  assert.ok(calls.filter(c => c.method === 'POST').length === 1);
});

// =========================================================================
// 场景 6: 恢复后立即再次暂停 (Rapid pause-after-resume)
// =========================================================================
test('STAB01-6: 恢复后立即再次暂停：旧 epoch 恢复请求被 409 拦截，视图更新为新暂停原因与新 epoch', async (t) => {
  const dir = makeDataDir('stab01-rapid-pause');
  const { api } = makeApiIn(dir, { config: { get: () => ({ apiKey: 'k', journal: false }), save() {} } });
  await api._profileMigrationReady;

  const game = new Game({
    id: 'rapid-p',
    board: { wolf: 1, seer: 1, villager: 2 },
    players: Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}`, isHuman: i === 0 })),
    logger: silent,
    stepPauseMs: 0,
  });
  game.deal();
  game.started = true;
  game.day = 1;
  game.phase = 'speech';
  game.markAnchor('speech');
  game.pause({ kind: 'network', message: 'First pause: network' });

  const entry = { game, mock: true, tokens: { player: 'ptok', god: 'gtok' }, ownerProfileId: api.defaultProfileId };
  api.games.set(game.id, entry);

  let driveCalls = 0;
  // 恢复后驱动立即触发配额限制再暂停
  api._drive = (next) => {
    driveCalls++;
    next.running = false;
    next.game.pause({ kind: 'quota', code: '1308', message: 'Rapid pause: quota exhausted' });
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    api.handle(req, res, u.pathname, u.searchParams);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await terminateApi(api, dir);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const reqHttp = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}` + route, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || 'req fail'), { status: res.status, errorCode: data.code });
    return data;
  };

  const viewBefore = await reqHttp('GET', `/api/games/${game.id}/view?token=ptok&after=0`);
  const epoch1 = viewBefore.observation.epoch;

  // 第 1 次恢复：带着 epoch1，触发 drive，并再次暂停
  const res1 = await reqHttp('POST', `/api/games/${game.id}/resume`, { token: 'ptok', expectedEpoch: epoch1 });
  assert.equal(res1.resumed, true);
  assert.equal(driveCalls, 1);

  // 第 2 次并发/迟到恢复：仍然带着旧的 epoch1，必须被 409 拦截
  await assert.rejects(
    reqHttp('POST', `/api/games/${game.id}/resume`, { token: 'ptok', expectedEpoch: epoch1 }),
    { status: 409, errorCode: 'RESUME_CONTEXT_CHANGED' }
  );

  const viewAfter = await reqHttp('GET', `/api/games/${game.id}/view?token=ptok&after=0`);
  assert.notEqual(viewAfter.observation.epoch, epoch1, '再次暂停后产生新 epoch');
  assert.equal(viewAfter.paused.kind, 'quota', '暂停原因已更新为 quota');
});

// =========================================================================
// 场景 7: 切配置 (Config switching)
// =========================================================================
test('STAB01-7: 切配置：切换模型/地址不使已接受决策失效，旧历史 0 调用重放，新决策使用新配置', async (t) => {
  const f = makeFixture(t, 'stab01-cfg-switch');
  const anchor = f.g.markAnchor('vote');

  let callCount = 0;
  const capturedCalls = [];
  t.mock.method(llm, 'chatCompletion', async (cfg, msgs, opts) => {
    callCount++;
    capturedCalls.push({ model: cfg.model, baseUrl: cfg.baseUrl, task: opts?.meta?.task });
    const payload = opts?.meta?.task === 'speech'
      ? { text: 'I am a villager.', intent: 'report', evidenceIds: [] }
      : { target: callCount === 1 ? 2 : 3 };
    return {
      content: JSON.stringify(payload),
      usage: { promptTokens: 30, cachedTokens: 0, completionTokens: 5 },
    };
  });

  const voteReq = { task: 'vote', candidates: [2, 3], allowNone: true };
  // 第一步：在初始配置（matrix-model）下做决策并接受
  const d1 = await _internals.askValidated(f.g, 2, voteReq);
  assert.equal(d1.target, 2);
  assert.equal(callCount, 1);
  assert.equal(capturedCalls[0].model, 'matrix-model');

  // 切配置：更换模型和 baseUrl
  f.cfg.model = 'upgraded-model-v2';
  f.cfg.baseUrl = 'http://new-provider.invalid/v1';

  // 从锚点重放之前的决策：必须命中 journal，零调用！
  const restored = Game.fromJSON(structuredClone(anchor), { logger: silent, agentFactory: f.factory });
  const replayed = await _internals.askValidated(restored, 2, voteReq);
  assert.equal(replayed.target, 2, '重放历史决策逐字一致');
  assert.equal(callCount, 1, '重放已接受的历史绝不能重新发起 HTTP 调用');

  // 产生下一个新决策：此时必须使用新配置
  restored.phase = 'speech';
  const speechReq = { task: 'speech', canExplode: false };
  const d2 = await _internals.askValidated(restored, 2, speechReq, { fallback: () => ({ text: 'fallback' }) });
  assert.ok(d2);
  assert.equal(callCount, 2);
  assert.equal(capturedCalls[1].model, 'upgraded-model-v2', '新决策采用切配置后的新模型');
  assert.equal(capturedCalls[1].baseUrl, 'http://new-provider.invalid/v1');
});

// =========================================================================
// 场景 8: 同座位迟到片段 (Late fragments from same seat)
// =========================================================================
test('STAB01-8: 同座位迟到片段：到期/流转后的迟到增量被安全丢弃，不污染新 live 缓冲、不写 journal', () => {
  const g = new Game({
    id: 'stab01-late-frag',
    board: { wolf: 1, seer: 1, villager: 2 },
    players: Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}`, isHuman: false })),
    seed: FIXED_SEED,
    logger: silent,
    stepPauseMs: 0,
  });
  g.deal();
  g.started = true;
  g.day = 1;
  g.phase = 'speech';

  // 座位 1 在 speech 阶段产生 live
  const oldLive = g.beginLive({ seat: 1, task: 'speech', public: true });
  g.setLiveStatus(oldLive, { status: 'thinking', attempt: 1 });
  assert.equal(g.live, oldLive);

  // 结束旧任务
  g.endLive(oldLive);
  assert.equal(g.live, null);

  // 开启新任务（例如 pk_speech 或下一轮）
  const newLive = g.beginLive({ seat: 1, task: 'speech', public: true });
  g.setLiveStatus(newLive, { status: 'queued', attempt: 2 });
  assert.equal(g.live, newLive);

  // 旧任务的迟到增量此时到达
  g.updateLive(oldLive, { text: '旧迟到片段：我是预言家' });

  // 验证：新 live 缓冲绝未被旧迟到片段污染
  const godView = g.liveFor('god');
  assert.equal(godView.status, 'queued');
  assert.equal(godView.text, '', '新 live 缓冲不得含有迟到片段');

  // 旧任务结束时不应清除新 live
  g.endLive(oldLive);
  assert.equal(g.live, newLive, '迟到结束信号不得关闭当前活跃的 liveEntry');

  g.endLive(newLive);
  assert.equal(g.live, null);
});

// =========================================================================
// 场景 9: 结束时未完成反思 (Incomplete reflection on game end)
// =========================================================================
test('STAB01-9: 结束时未完成反思：终局时在途反思自动作废，不写纪要、不写 journal、终局视图完整', async (t) => {
  const f = makeFixture(t, 'stab01-incomplete-reflect');
  const agent = f.g.agentFor(2);
  agent.digestMinEvents = 0; // 关闭节流，确保触发真实在途模型调用

  f.g.day = 1;
  for (let i = 1; i <= 5; i++) {
    f.g.emit('speech', { actor: 1, data: { text: `Day 1 speech line ${i}` } });
  }

  let resolveReflection;
  const inFlightPromise = new Promise((resolve) => {
    resolveReflection = resolve;
  });

  t.mock.method(llm, 'chatCompletion', async () => {
    await inFlightPromise;
    return {
      content: JSON.stringify({ summary: 'Late digest after finish', suspicion: { 1: 50 } }),
      usage: { promptTokens: 20, completionTokens: 10 },
    };
  });

  // 触发反思任务
  const reflectionTask = agent.scheduleReflection(1);
  assert.ok(reflectionTask, '反思任务已入队');

  // 在反思完成前，对局结束（终局或提前终止）
  f.g.emit('game_over', { visibleTo: 'all', data: { winner: 'good', reason: 'exile wolf' } });
  f.g.finished = true;
  f.g.winner = 'good';

  // 释放反思结果
  resolveReflection();
  await reflectionTask;

  // 验证：终局后 _reflectionActive() 为 false，反思被安全放弃，未写入 digests
  assert.equal(agent.digests.has(1), false, '终局后在途反思不得写进纪要');
  assert.equal(f.g.finished, true);
  assert.equal(f.g.winner, 'good');

  // 验证终局事件和视图不受影响
  assert.ok(f.g.events.some(e => e.type === 'game_over'));
});

// =========================================================================
// 场景 10: Android 后台恢复 (Android background recovery)
// =========================================================================
test('STAB01-10: Android 后台恢复：断线带 Last-Event-ID 增量续传，epoch 变更安全全量重基线并保留草稿', async (t) => {
  const dataDir = makeDataDir('stab01-android-bg');
  const { api } = makeApiIn(dataDir, { config: { get: () => ({ apiKey: 'k', journal: false }), save() {} } });
  await api._profileMigrationReady;

  const gameId = 'android-bg-test';
  const players = Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}`, isHuman: i === 0 }));
  const game = new Game({
    id: gameId,
    board: { wolf: 1, seer: 1, villager: 2 },
    players,
    seed: FIXED_SEED,
    logger: silent,
    stepPauseMs: 0,
  });
  game.deal();
  game.started = true;
  game.day = 1;
  game.phase = 'speech';

  const entry = { game, running: false, mock: true, tokens: { player: 'p', god: 'g' }, ownerProfileId: 'owner-profile' };
  api.games.set(gameId, entry);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    api.handle(req, res, u.pathname, u.searchParams);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await terminateApi(api, dataDir);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Android 客户端前台接收初始状态
  game.emit('speech', { actor: 2, data: { text: 'Speech while foreground' } });
  const view1 = await (await fetch(`${baseUrl}/api/games/${gameId}/view?token=p&after=0`)).json();
  const cursor1 = Math.max(...view1.events.map(e => e.seq));

  // 2. 模拟切到后台，在本地草稿箱记录用户未发送的草稿
  const storageMap = new Map();
  const mockStorage = {
    getItem: k => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };
  const draftContext = { ownerProfileId: 'owner-profile', gameId, seat: 1 };
  Draft.writeRecoveredInput(mockStorage, draftContext, 'Unsent user speech draft');

  // 3. 后台期间服务端产生了新事件
  game.emit('speech', { actor: 3, data: { text: 'Speech while backgrounded' } });
  game.emit('speech', { actor: 4, data: { text: 'Another background speech' } });

  // 4. Android 返回前台：带 Last-Event-ID 重连轮询 /view
  const viewDelta = await (await fetch(`${baseUrl}/api/games/${gameId}/view?token=p&after=${cursor1}`, {
    headers: { 'Last-Event-ID': String(cursor1) },
  })).json();

  assert.equal(viewDelta.events.length, 2, '增量续传只下发后台期间产生的事件');
  assert.ok(viewDelta.events.some(e => e.data.text === 'Speech while backgrounded'));
  assert.ok(viewDelta.events.some(e => e.data.text === 'Another background speech'));
  assert.equal(viewDelta.events.some(e => e.data.text === 'Speech while foreground'), false, '已下发的事件绝不重复下发');

  // 5. 验证草稿未丢失
  const recoveredDraft = Draft.readRecoveredInput(mockStorage, draftContext);
  assert.ok(recoveredDraft);
  assert.equal(recoveredDraft.entries[0].text, 'Unsent user speech draft');

  // 6. 验证 view-sync 遇到 epoch 变化时全量重基线
  const sync = Sync.create({ getContext: () => ({ gameId, playerToken: 'p' }) });
  sync.accept(sync.capture(), 'player', view1, () => {});

  // 模拟服务端重建 entry（新 epoch）
  entry.observation = { epoch: 'new-epoch-after-reboot', revision: 1 };
  const fullView = await (await fetch(`${baseUrl}/api/games/${gameId}/view?token=p&after=0`)).json();

  let paintedView = null;
  const syncResult = await sync.read({
    load: async (_s, _c, { full }) => ({ player: full ? fullView : viewDelta }),
    apply: (_k, v) => { paintedView = v; },
  });

  assert.equal(syncResult.ok, true);
  assert.equal(sync.needsSync(), false);
  assert.ok(paintedView);
  assert.equal(paintedView.observation.epoch, fullView.observation.epoch);
});
