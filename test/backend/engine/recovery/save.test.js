/**
 * save.test.js — 存档与内存治理（P1-3）
 *
 * 改动前：`saveActive` 每 4 秒对每个进行中的对局做一次 `JSON.stringify` + `writeFileSync`，
 *         而且 `game.toJSON()` 与 `anchor` 都带 events → 事件流被序列化两遍。
 * 改动后：脏标记（没变就不写）+ 异步原子写（不再阻塞事件循环）+ 存档去重 + 内存 TTL/LRU。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Api } = require('../../../../src/api');
const { Game } = require('../../../../src/engine/game/game');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {}, closeGameLog() {} };
// NEW-17：存档目录必须落在**本用例独占**的 dataDir 下，绝不能用仓库的 <repo>/saves ——
// 同一批固定 id（'save-dirty-a' …）在两个并行全量里会互相覆盖/互删，跑崩还会污染真实存档目录。
const { makeDataDir, savesOf, terminateAfter } = require('../../../helpers/helpers-tmpdir');

/** 建独占 dataDir 的 Api（saveDir = <dataDir>/saves）；用例结束由夹具删根目录（失败路径同样生效） */
async function makeApi(t) {
  const dataDir = makeDataDir('save');
  const api = new Api({ config: { get: () => ({ apiKey: 'k' }), save() {} }, logger: silentLogger, saveDir: savesOf(dataDir) });
  terminateAfter(t, api, dataDir);
  // Tests create saves directly, bypassing createGame's migration barrier.
  // Finish migration first so it cannot reformat the same file during size/atomic-write assertions.
  await api._profileMigrationReady;
  return api;
}
/** 本用例独占存档目录下的存档文件路径（目录来自 api.saveDir，不再是仓库 <repo>/saves） */
const saveFile = (api, id) => path.join(api.saveDir, `${id}.json`);
function makeGame(id, seats = 5) {
  const board = seats === 5
    ? { wolf: 1, seer: 1, witch: 1, villager: 2 }
    : { wolf: 2, seer: 1, witch: 1, hunter: 1, villager: 3 };
  const players = Array.from({ length: seats }, (_, i) => ({ name: `P${i + 1}`, isHuman: false }));
  const g = new Game({ id, board, players, stepPauseMs: 1, logger: silentLogger });
  g.deal();
  g.started = true;
  return g;
}
function entryFor(g, extra = {}) {
  return { game: g, tokens: { player: 'p', god: 'g' }, running: false, mock: true, createdAt: Date.now(), lastAccess: Date.now(), ...extra };
}
const cleanup = (api, ids) => { for (const id of ids) { fs.rmSync(saveFile(api, id), { force: true }); fs.rmSync(saveFile(api, id) + '.tmp', { force: true }); } };

/**
 * 等这一局的存档写**真正**全部落地（含「待补写」那一轮）。
 *
 * 为什么不能用固定睡眠（R-10，实测全量并发下约 3 次 1 次红）：`saveGameDoc` 在 finally 里
 * 把待补写以 fire-and-forget 方式再发一次，并在**同一个 finally 内**同步把 `entry.savePromise`
 * 换成新的 Promise；固定 `setTimeout(20)` 在负载下等不到它结束，`entry.saving` 仍为 true，
 * 断言便偶发失败。这里改为跟随 `entry.savePromise` 直到没有在飞写 —— 等待方式变确定，
 * 断言口径（补写会落地、并排写被禁止）一个字都没改。
 *
 * @param {object} entry 内存对局 Entry
 * @returns {Promise<void>} 全部写落地后完成；轮次异常时由断言直接失败，不会死等
 */
async function waitForSaves(entry) {
  for (let round = 0; round < 5 && entry.savePromise; round++) await entry.savePromise;
  assert.strictEqual(entry.savePromise, null, '补写轮次异常：等待 5 轮后仍有在飞写（真实回归请查 saveGameDoc）');
}

// ---------- 脏标记 ----------
test('脏标记：状态没变就不再写盘（4s 定时器在长 LLM 调用期间基本全是空转）', async (t) => {
  const ids = ['save-dirty-a'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    const entry = entryFor(g);
    assert.strictEqual(await api.saveGame(entry), true, '首次应写入');
    assert.strictEqual(await api.saveGame(entry), false, '无变化时应跳过（这是省下大部分磁盘操作的来源）');
    assert.strictEqual(await api.saveGame(entry), false, '再跳一次');
    g.emit('system', { visibleTo: 'all', text: '来了条新事件' }); // 事件 → seq 变化 → 变脏
    assert.strictEqual(await api.saveGame(entry), true, '有新事件后应重新写入');
    assert.strictEqual(await api.saveGame(entry), false);
    g.pause({ kind: 'quota', code: '1113', message: '配额' });
    // Windows fs 瞬态：有界重试吸收偶发 rename 失败
    let pauseOk = false;
    for (let i = 0; !pauseOk && i < 3; i++) { pauseOk = await api.saveGame(entry); if (!pauseOk) await new Promise(r => setTimeout(r, 100)); }
    assert.ok(pauseOk, '暂停状态变化应落盘');
  } finally { cleanup(api, ids); }
});

test('脏标记：force 强制写入（终局/暂停等关键节点用）', async (t) => {
  const ids = ['save-force'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    const entry = entryFor(g);
    await api.saveGame(entry);
    assert.strictEqual(await api.saveGame(entry), false);
    // force 写盘在 Windows 上可能被杀软/占用瞬时打断（rename EPERM），有界重试吸收瞬态
    let forced = false;
    for (let i = 0; !forced && i < 3; i++) forced = await api.saveGame(entry, { force: true });
    assert.strictEqual(forced, true, 'force 必须无视脏标记');
  } finally { cleanup(api, ids); }
});

// ---------- 去重 ----------
test('去重：events 只在 anchor 里存一份（旧实现两处都存，46.5% 体积是纯重复）', async (t) => {
  const ids = ['save-dedup'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    for (let i = 0; i < 40; i++) g.emit('speech', { actor: 1, data: { text: `发言${i}`, context: 'day' } });
    g.markAnchor('speech');
    const entry = entryFor(g);
    await api.saveGame(entry, { force: true });
    const doc = JSON.parse(fs.readFileSync(saveFile(api, ids[0]), 'utf8'));
    assert.strictEqual(doc.game.events, undefined, '存档元数据里不应再有 events');
    assert.ok(Array.isArray(doc.anchor.events) && doc.anchor.events.length > 0, 'anchor 必须保留事件流（恢复要用）');
    // listSaves 依赖的元数据字段一个都不能少
    for (const k of ['id', 'day', 'phase', 'finished', 'started', 'winner', 'winReason', 'players']) {
      assert.ok(k in doc.game, `存档元数据缺少 listSaves 需要的字段：${k}`);
    }
  } finally { cleanup(api, ids); }
});

test('去重：事件越多，省下的体积比例越接近一半', async (t) => {
  const ids = ['save-dedup-size'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0], 8);
    for (let i = 0; i < 300; i++) g.emit('speech', { actor: 1, data: { text: `这是一条比较长的发言内容${i}`, context: 'day' } });
    g.markAnchor('speech');
    const entry = entryFor(g);
    await api.saveGame(entry, { force: true });
    const saved = fs.statSync(saveFile(api, ids[0])).size;
    const withDup = Buffer.byteLength(JSON.stringify({ tokens: entry.tokens, mock: true, game: g.toJSON(), anchor: g._anchor }));
    const ratio = 1 - saved / withDup;
    console.log(`      → 存档 ${(saved / 1024).toFixed(1)}KB vs 旧实现 ${(withDup / 1024).toFixed(1)}KB，省了 ${(ratio * 100).toFixed(1)}%`);
    assert.ok(ratio > 0.4, `事件流占大头时去重应省下 40% 以上，实际 ${(ratio * 100).toFixed(1)}%`);
  } finally { cleanup(api, ids); }
});

// ---------- 异步 + 原子 ----------
test('异步原子写：不留 .tmp 残留文件、内容始终是完整 JSON', async (t) => {
  const ids = ['save-atomic'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    const entry = entryFor(g);
    await api.saveGame(entry, { force: true });
    assert.ok(fs.existsSync(saveFile(api, ids[0])), '主文件应存在');
    assert.ok(!fs.existsSync(saveFile(api, ids[0]) + '.tmp'), '不应留下 .tmp');
    const doc = JSON.parse(fs.readFileSync(saveFile(api, ids[0]), 'utf8'));
    assert.strictEqual(doc.game.id, ids[0]);
    assert.ok(doc.savedAt > 0, '应记录落盘时间');
  } finally { cleanup(api, ids); }
});

test('并发保护：同一对局不会并发写（避免两个 .tmp 互相覆盖），但会补一次写', async (t) => {
  const ids = ['save-concurrent'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    const entry = entryFor(g);
    const p1 = api.saveGame(entry, { force: true });   // 在飞
    const secondP = api.saveGame(entry, { force: true }); // 撞上在飞的写
    // 整改（审核 P1-4）：在飞期间的第二次调用返回在途 Promise（优雅退出等得到），
    // 且登记一次待补写 —— 并排写仍然被禁止
    assert.ok(secondP && typeof secondP.then === 'function', '第二次调用必须返回在途 Promise');
    assert.strictEqual(entry.pendingSave, true, '应登记一次待补写');
    const second = await secondP;
    assert.strictEqual(second, true);
    await p1;
    // R-10：不再用固定 20ms 睡眠等补写落地（负载下会等不到），改为等真实的在飞写结束
    await waitForSaves(entry);
    assert.strictEqual(entry.saving, false);
    assert.ok(fs.existsSync(saveFile(api, ids[0])));
  } finally { cleanup(api, ids); }
});

// ---------- 内存治理 ----------
test('内存治理：TTL 清掉久未访问的对局', async (t) => {
  const api = await makeApi(t);
  api.games.clear();
  const now = Date.now();
  api.games.set('old', entryFor(makeGame('mem-old'), { lastAccess: now - 60 * 60 * 1000 }));
  api.games.set('fresh', entryFor(makeGame('mem-fresh'), { lastAccess: now }));
  const dropped = api.pruneGames({ maxEntries: 50, ttlMs: 30 * 60 * 1000 });
  assert.strictEqual(dropped, 1);
  assert.ok(!api.games.has('old'), '超过 TTL 的应被清掉');
  assert.ok(api.games.has('fresh'));
});

test('内存治理：正在跑的对局绝不能被清（驱动循环还持有它，丢掉会让前端 404）', async (t) => {
  const api = await makeApi(t);
  api.games.clear();
  api.games.set('running', entryFor(makeGame('mem-running'), { running: true, lastAccess: 0 }));
  const dropped = api.pruneGames({ maxEntries: 1, ttlMs: 1 });
  assert.strictEqual(dropped, 0);
  assert.ok(api.games.has('running'), '运行中的对局必须保留');
});

test('内存治理：LRU 上限按最后访问时间淘汰（已结束的优先）', async (t) => {
  const api = await makeApi(t);
  api.games.clear();
  const now = Date.now();
  for (let i = 0; i < 5; i++) api.games.set('lru' + i, entryFor(makeGame('mem-lru' + i), { lastAccess: now - (5 - i) * 1000 }));
  const dropped = api.pruneGames({ maxEntries: 2, ttlMs: 365 * 24 * 3600 * 1000 });
  assert.strictEqual(dropped, 3);
  assert.strictEqual(api.games.size, 2);
  assert.ok(api.games.has('lru4') && api.games.has('lru3'), '应留下最近访问的两个');
});

test('内存治理：被清掉的对局仍能从磁盘存档恢复（内存只是缓存）', async (t) => {
  const ids = ['save-evict-resume'];
  const api = await makeApi(t);
  try {
    const g = makeGame(ids[0]);
    g.markAnchor('speech');
    const entry = entryFor(g);
    await api.saveGame(entry, { force: true });
    api.games.clear();
    api.pruneGames({ maxEntries: 1, ttlMs: 0 });
    assert.strictEqual(api.games.size, 0);
    const doc = api.loadSaveDoc(ids[0]);
    assert.ok(doc && doc.anchor, '存档仍在，随时可恢复');
    assert.strictEqual(doc.anchor.nextPhase, 'speech');
  } finally { cleanup(api, ids); }
});

// ---------- saveActive 的整体行为 ----------
test('saveActive：只处理进行中的对局，且无变化时一次盘都不碰', async (t) => {
  const ids = ['save-active-live', 'save-active-done'];
  const api = await makeApi(t);
  try {
    api.games.clear();
    const live = makeGame(ids[0]);
    const done = makeGame(ids[1]);
    done.finished = true;
    const el = entryFor(live);
    api.games.set(ids[0], el);
    api.games.set(ids[1], entryFor(done));
    assert.ok((await api.saveActive()) >= 1, '定时存盘应等到写盘任务真正完成');
    assert.ok(fs.existsSync(saveFile(api, ids[0])), '进行中的对局应被定时落盘');
    assert.ok(!fs.existsSync(saveFile(api, ids[1])), '已结束的对局不再参与定时落盘');
    assert.strictEqual(el.savedStamp !== undefined, true, '应记录脏标记');
    // saveActive 的返回值还会计入已兑现的 savePromise；用旧时间戳直接检查
    // 第二次调用是否真正碰了磁盘，不用固定 sleep 猜异步写何时结束。
    const baseline = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(saveFile(api, ids[0]), baseline, baseline);
    await api.saveActive();
    assert.strictEqual(fs.statSync(saveFile(api, ids[0])).mtimeMs, baseline.getTime(), '无变化时一次盘都不该碰');
    assert.strictEqual(el.saving, false);
  } finally { cleanup(api, ids); }
});
