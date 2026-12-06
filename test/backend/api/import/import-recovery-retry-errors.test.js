// RF-B1／AC-B01：清理重试遇到"读不到目录"时**不得**报告成功
//
// ## 本文件钉住的不变量
//   ① `ENOENT`（首次运行还没有 saves 目录）＝「没有待清理记录」→ 200 且 cleaned=0；
//   ② 其它目录级 IO 故障（EACCES／EPERM／EIO）＝**真实故障** → 5xx，绝不返回 200；
//   ③ GET 与 POST 两个入口对同一故障给出**同一类**语义（不能一个 500 一个 200）；
//   ④ 错误文案脱敏：不得回显本机绝对路径；
//   ⑤ `importApplyRes` 的自动重试入口在无法确认清理结果时，**不得**让调用方以为"没有残留"
//      —— 它必须显式标记"未确认"，而不是静默当作干净。
//
// ## 为什么需要这条用例（真实缺陷）
// 旧实现 `retryImportRecoveries` 的目录级 catch 是 `catch (_) { return { cleaned: 0, kept: [] } }`，
// 把 EACCES 与 ENOENT 混为一谈。管理端因此看到 200／remaining=0，以为残留已清空，
// 实际是**根本读不到目录**。GET 侧早已修正，POST 侧没有——两个入口语义不一致。
//
// 隔离：每个用例独占 dataDir；`fs.readdirSync` 的故障注入只针对该用例的 saves 目录，
// 且必定在 finally 里还原，不污染其它用例与真实数据。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { makeDataDir, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { Api } = require('../../../../src/api');

const silentLogger = { info() {}, warn() {}, error() {} };

/** 在独占根里建 Api（saveDir = <dataDir>/saves，makeDataDir 已建好该目录） */
function makeApiIn(dataDir) {
  return new Api({
    config: { get: () => ({ apiKey: '', journal: false }), save() {} },
    logger: silentLogger,
    saveDir: path.join(dataDir, 'saves'),
  });
}

/** 起真实 HTTP 服务并把请求交给 api.handle；关闭钩子先于清理钩子注册 */
async function serve(t, api) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    void api.handle(req, res, u.pathname, u.searchParams);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * 让 `fs.readdirSync(target)` 抛出指定 errno，其余路径行为不变；返回还原函数。
 * 只影响目标目录，且调用方必须在 finally 里还原。
 */
function failReaddirSync(target, code) {
  const real = fs.readdirSync;
  fs.readdirSync = function patched(p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(target)) {
      const e = new Error(`${code}: simulated directory read failure`);
      e.code = code;
      e.path = String(p);
      throw e;
    }
    return real.call(fs, p, ...rest);
  };
  return () => { fs.readdirSync = real; };
}

/** 管理端 POST retry（真实 HTTP，带管理令牌与同源头） */
async function postRetry(base) {
  const res = await fetch(`${base}/api/import/recoveries/retry`, {
    method: 'POST',
    headers: { origin: base, host: new URL(base).host },
  });
  let body = null;
  try { body = await res.json(); } catch { /* 允许非 JSON */ }
  return { status: res.status, body, text: JSON.stringify(body || '') };
}

test('① 目录不存在（ENOENT）＝没有待清理记录：200 且 cleaned=0', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  fs.rmSync(api.saveDir, { recursive: true, force: true }); // 模拟"首次运行还没有 saves"
  const base = await serve(t, api);

  const r = await postRetry(base);
  assert.strictEqual(r.status, 200, 'ENOENT 属于"没有待清理记录"，不是故障');
  assert.strictEqual(r.body.cleaned, 0);
  assert.strictEqual(r.body.remaining, 0);
});

test('② 目录读不到（EACCES）必须 5xx，不得报 200 成功（本用例是 ACC R1-01 的反例）', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  const base = await serve(t, api);

  const restore = failReaddirSync(api.saveDir, 'EACCES');
  try {
    const r = await postRetry(base);
    assert.ok(r.status >= 500 && r.status < 600,
      `读不到目录必须 5xx，实际 ${r.status}／${r.text}`);
    assert.ok(!/remaining"\s*:\s*0/.test(r.text),
      `不得回报 remaining=0 的虚假确认，实际 ${r.text}`);
  } finally { restore(); }
});

test('③ GET 与 POST 对同一故障给出同一类语义（不能一个 500 一个 200）', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  const base = await serve(t, api);

  const restore = failReaddirSync(api.saveDir, 'EPERM');
  try {
    const get = await fetch(`${base}/api/import/recoveries`, {
      headers: { origin: base, host: new URL(base).host },
    });
    const post = await postRetry(base);
    assert.ok(get.status >= 500, `GET 应 5xx，实际 ${get.status}`);
    assert.ok(post.status >= 500, `POST 应 5xx，实际 ${post.status}`);
  } finally { restore(); }
});

test('④ 错误文案脱敏：不得回显本机绝对路径', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  const base = await serve(t, api);

  const restore = failReaddirSync(api.saveDir, 'EIO');
  try {
    const r = await postRetry(base);
    const normalized = r.text.replace(/\\\\/g, '/');
    assert.ok(!normalized.includes(dataDir.replace(/\\/g, '/')),
      `响应不得包含本机绝对路径，实际 ${r.text}`);
    assert.ok(!/[A-Za-z]:\//.test(normalized), `响应不得包含盘符路径，实际 ${r.text}`);
  } finally { restore(); }
});

test('⑤ 正常可读时仍照常清理：写一条恢复记录后 retry 消化它（修复不得误伤成功路径）', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  const base = await serve(t, api);

  // 一条"目标已不存在"的恢复记录 → 应当被消化并删除记录文件
  const rec = { profileId: null, residue: ['no-such-game.json'], error: '', createdAt: Date.now() };
  const name = '.import-recovery-rf-b1.json';
  fs.writeFileSync(path.join(api.saveDir, name), JSON.stringify(rec));

  const r = await postRetry(base);
  assert.strictEqual(r.status, 200, '可读目录必须仍然成功');
  assert.strictEqual(r.body.cleaned, 1, '应消化该记录');
  assert.ok(!fs.existsSync(path.join(api.saveDir, name)), '已消化的记录必须从磁盘删除');
});

test('⑤b 内部入口 `_retryImportRecoveries` 的成功语义不变（失败时才改变）', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);

  const r1 = await api._retryImportRecoveries();
  assert.strictEqual(r1.status, 200, '无记录时仍返回 200');
  assert.strictEqual(r1.body.cleaned, 0);
  assert.deepStrictEqual(r1.body.kept, []);
});

/** 构造一个最小的合法导入包（形状与 import-rollback.test.js 的夹具一致） */
function minimalPackage(id) {
  return {
    manifest: { exportVersion: 1, packageId: `pkg-${id}`, createdAt: '2026-01-01T00:00:00.000Z', source: '测试', counts: { games: 1, notes: 1 } },
    profile: { nickname: `n-${id}`, avatarId: 'scholar', bio: '' },
    games: [{
      id: `g-${id}`, finished: true, day: 1, winner: 'good', winReason: 'x', mock: true, savedAt: 1,
      players: [{ seat: 1, name: 'a', isHuman: false, role: 'villager' }], events: [], board: { wolf: 1, villager: 2 }, rules: {},
    }],
    notes: { [`g-${id}`]: { schemaVersion: 2, profileId: 'o', gameId: `g-${id}`, revision: 1, seats: { 1: { leaning: 'lean_wolf' } } } },
  };
}

test('⑥ importApplyRes 的自动清理入口：读不到目录时不得让调用方以为"没有残留"', async (t) => {
  const dataDir = makeDataDir();
  const api = makeApiIn(dataDir);
  terminateAfter(t, () => api, dataDir);
  const base = await serve(t, api);

  const restore = failReaddirSync(api.saveDir, 'EACCES');
  let status = 0;
  let body = null;
  try {
    const res = await fetch(`${base}/api/profiles/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, host: new URL(base).host },
      body: JSON.stringify({ package: minimalPackage('rfb1') }),
    });
    status = res.status;
    try { body = await res.json(); } catch { /* 允许非 JSON */ }
  } finally { restore(); }

  // 导入本身可能成功（数据已落盘），也可能因读不到目录而整体失败 —— 两种都允许，
  // 唯一不允许的是：**声称 ok 且对残留一言不发**。
  if (status === 200 && body && body.ok === true) {
    assert.strictEqual(body.recoveryUnconfirmed, true,
      '导入成功但清理结果无法确认时，必须显式标记 recoveryUnconfirmed');
    assert.ok(typeof body.recoveryError === 'string' && body.recoveryError.length > 0,
      '必须给出（已脱敏的）未确认原因');
    assert.ok(!Array.isArray(body.pendingRecoveries),
      '无法确认时不得给出"没有残留"的空清单暗示');
  } else {
    assert.ok(status >= 400, `要么成功并标记未确认，要么明确失败；实际 ${status}／${JSON.stringify(body)}`);
  }
});
