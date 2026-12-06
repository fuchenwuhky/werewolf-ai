// BE-B1／AC-B01：导入恢复记录的真实 HTTP 往返与错误分类
//
// 为什么单独一个文件：`GET /api/import/recoveries` 与 `POST /api/import/recoveries/retry`
// 这一对管理端入口此前**没有任何 HTTP 级用例**（`test/backend/api/import-rollback.test.js` 只覆盖
// `retryImportRecoveries` 的内部调用），于是 `src/api/common/route-dispatcher.js` 里
// 少了一个 `path` 依赖也没人发现：读取有效记录时抛 `ReferenceError`，被紧邻的 catch
// 统一标成 `reason: 'corrupt'`，管理端因此把**有效**的恢复记录报成损坏。
//
// 本文件用**真实 HTTP 服务 + 真实分发**（`http.createServer` + `api.handle` + `fetch`）
// 钉住三件事：
//   ① 有效记录必须如实上报（不误报 corrupt）；
//   ② 损坏（JSON 解析失败）与 IO 故障（读不到）必须是**两种**明确的分类；
//   ③ 任何响应都不得回显本机绝对路径（残留清单只给相对名，错误文案做脱敏）。
//
// 隔离约定：每个用例一份 `makeDataDir()` 独占根；清理用 `terminateAfter(t, () => api, dataDir)`
// ——它在删除前先等档案迁移收尾，避免「先删目录、后写文件」的 Windows 竞态。
// 注意 node:test 的 `t.after` 按**注册顺序**执行，所以删根的钩子必须先于其它钩子注册。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const events = require('node:events');

const { makeDataDir, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { Api } = require('../../../../src/api');

const silentLogger = { info() {}, warn() {}, error() {} };

/** 在独占根里建一个 Api（saveDir = <dataDir>/saves，已由 makeDataDir 建好） */
function makeApiIn(dataDir) {
  return new Api({
    config: { get: () => ({ apiKey: '', journal: false }), save() {} },
    logger: silentLogger,
    saveDir: path.join(dataDir, 'saves'),
  });
}

/**
 * 起一个真实 HTTP 服务，把请求交给 api.handle 分发；返回 `http://127.0.0.1:<port>`。
 * 服务关闭钩子在此注册（早于用例后续的 t.after），保证不会留下监听端口。
 */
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
 * 直接调 api.handle 的替身响应，用于注入「非回环来源地址」这类真实 HTTP 造不出的条件。
 * 与真实 HTTP 走同一条分发链，只是把 socket 与 res 换成可控对象。
 */
async function callApiDirect(api, method, pathname, { remoteAddress = '127.0.0.1' } = {}) {
  const u = new URL(pathname, 'http://localhost');
  const req = new events.EventEmitter();
  req.method = method;
  req.headers = { host: 'localhost:3210' };
  req.socket = { remoteAddress };
  const box = { headers: {} };
  box.res = {
    writeHead(code, headers) { box.code = code; Object.assign(box.headers, headers || {}); },
    end(b) { box.raw = b; },
    setHeader(k, v) { box.headers[k.toLowerCase()] = v; },
  };
  process.nextTick(() => req.emit('end'));
  await api.handle(req, box.res, u.pathname, u.searchParams);
  return { status: box.code, raw: box.raw != null ? String(box.raw) : null, body: box.raw ? JSON.parse(box.raw) : null };
}

/** 写一份有效的恢复记录（字段与 src/api/routes/profile-transfer-routes.js 落盘的一致） */
function writeRecord(savesDir, name, rec) {
  fs.writeFileSync(path.join(savesDir, name), JSON.stringify(rec, null, 2));
}

/** 断言一段文本里不含本机绝对路径（含独占根与保存目录） */
function assertNoLocalPaths(text, dirs, label) {
  for (const d of dirs) {
    assert.ok(!String(text).includes(d), `${label} 不得回显本机绝对路径 ${d}：${String(text).slice(0, 300)}`);
  }
}

test('AC-B01a 有效恢复记录必须如实上报：不得被 catch 误标成 corrupt（真实 GET HTTP 往返）', async (t) => {
  const dataDir = makeDataDir('recovery-valid');
  let api = null;
  terminateAfter(t, () => api, dataDir); // 先注册删根（FIFO 排在最前），构造失败也不漏
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const pid = '11111111-2222-3333-4444-555555555555';
  const name = '.import-recovery-11111111-2222-3333-4444-555555555555-1700000000000.json';
  // error 文案刻意带上绝对路径：真实 fs 故障消息就是这样，响应必须脱敏
  const rawError = `ENOSPC: no space left on device, write '${path.join(savesDir, 'abc.json')}'`;
  writeRecord(savesDir, name, {
    version: 2,
    profileId: pid,
    files: ['abc.json'],
    residue: ['abc.json'],
    profileCleaned: false,
    error: rawError,
    createdAt: 1700000000000,
  });

  const res = await fetch(`${base}/api/import/recoveries`);
  const text = await res.text();
  assert.strictEqual(res.status, 200, `有效记录必须 200，实际 ${res.status}：${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  assert.ok(Array.isArray(body.items), 'items 必须是数组');
  assert.strictEqual(body.items.length, 1, `有效记录必须被列出（实际 ${text.slice(0, 300)}）`);

  const item = body.items[0];
  assert.strictEqual(item.file, name, 'file 必须是记录文件名');
  assert.strictEqual(item.reason, undefined, `有效记录不得带 reason（被误标 corrupt 就是这个缺陷）：${JSON.stringify(item)}`);
  assert.strictEqual(item.profileId, pid, '必须上报 profileId 供管理端定位');
  assert.deepStrictEqual(item.residue, ['abc.json'], '必须上报残留清单');
  assert.strictEqual(item.createdAt, 1700000000000, '必须上报记录创建时间');
  assert.ok(typeof item.error === 'string' && item.error.length > 0, '必须上报错误摘要');
  assert.ok(item.error.length <= 120, `错误摘要必须截断到 120 字符以内（实际 ${item.error.length}）`);

  // ③ 无路径泄露：整段响应体都不得出现本机绝对路径
  assertNoLocalPaths(text, [dataDir, savesDir], 'GET /api/import/recoveries 响应');
});

test('AC-B01b 损坏的 JSON 记录分类为 corrupt，且保留在磁盘上不静默删除', async (t) => {
  const dataDir = makeDataDir('recovery-corrupt');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const name = '.import-recovery-corrupt-sample.json';
  fs.writeFileSync(path.join(savesDir, name), '{ not-json !!');

  const res = await fetch(`${base}/api/import/recoveries`);
  const text = await res.text();
  assert.strictEqual(res.status, 200, text.slice(0, 300));
  const body = JSON.parse(text);
  assert.strictEqual(body.items.length, 1);
  assert.strictEqual(body.items[0].file, name);
  assert.strictEqual(body.items[0].reason, 'corrupt', '解析失败必须分类为 corrupt');
  assert.strictEqual(body.items[0].profileId, undefined, '损坏记录不得编造 profileId');
  assert.ok(fs.existsSync(path.join(savesDir, name)), '损坏记录必须保留，不能因为读不了就删掉');
  assertNoLocalPaths(text, [dataDir, savesDir], 'GET 响应');
});

test('AC-B01c 读取发生 IO 故障时分类为 unreadable 并保留错误 code，不得与 corrupt 混为一谈', async (t) => {
  const dataDir = makeDataDir('recovery-eacces');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const name = '.import-recovery-eacces-sample.json';
  writeRecord(savesDir, name, { version: 2, profileId: 'p', files: [], createdAt: 1 });

  const realRead = fs.readFileSync;
  fs.readFileSync = function patchedRead(p, ...rest) {
    if (String(p).endsWith(name)) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });
    }
    return realRead.call(fs, p, ...rest);
  };
  let text;
  let status;
  try {
    const res = await fetch(`${base}/api/import/recoveries`);
    status = res.status;
    text = await res.text();
  } finally {
    fs.readFileSync = realRead;
  }

  assert.strictEqual(status, 200, text.slice(0, 300));
  const body = JSON.parse(text);
  assert.strictEqual(body.items.length, 1);
  assert.strictEqual(body.items[0].file, name);
  assert.strictEqual(body.items[0].reason, 'unreadable', 'IO 故障必须与 corrupt 区分开（否则管理端无法判断该修权限还是该删记录）');
  assert.strictEqual(body.items[0].code, 'EACCES', '必须保留真实 IO 错误 code 供排查');
  assertNoLocalPaths(text, [dataDir, savesDir], 'GET 响应');
});

test('AC-B01d 空保存目录返回空列表（不是失败，也不是伪造条目）', async (t) => {
  const dataDir = makeDataDir('recovery-empty');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  // 前置：目录里没有任何恢复记录（Api 构造会先建好 saves/ 与 review-jobs/，所以不能断言目录本身为空）
  assert.deepStrictEqual(fs.readdirSync(savesDir).filter((f) => f.startsWith('.import-recovery-')), [], '前置：不得存在恢复记录');
  const res = await fetch(`${base}/api/import/recoveries`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.deepStrictEqual(body.items, [], '空目录必须返回空列表');
});

test('AC-B01e 保存目录不存在视为无待清理记录（ENOENT 不算故障）', async (t) => {
  const dataDir = makeDataDir('recovery-nodir');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const base = await serve(t, api);

  fs.rmSync(path.join(dataDir, 'saves'), { recursive: true, force: true });
  const res = await fetch(`${base}/api/import/recoveries`);
  assert.strictEqual(res.status, 200, '首次运行还没有 saves 目录时不得报错');
  const body = await res.json();
  assert.deepStrictEqual(body.items, []);
});

test('AC-B01f 保存目录读不了（非 ENOENT 的真实 IO 故障）必须报 5xx，不得静默回「没有待清理记录」', async (t) => {
  const dataDir = makeDataDir('recovery-eprem');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const realReaddir = fs.readdirSync;
  fs.readdirSync = function patchedReaddir(p, ...rest) {
    if (String(p) === savesDir) {
      throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${p}'`), { code: 'EPERM' });
    }
    return realReaddir.call(fs, p, ...rest);
  };
  let text;
  let status;
  try {
    const res = await fetch(`${base}/api/import/recoveries`);
    status = res.status;
    text = await res.text();
  } finally {
    fs.readdirSync = realReaddir;
  }

  assert.ok(status >= 500 && status <= 599, `目录读不了必须报 5xx（实际 ${status}：${text.slice(0, 300)}）`);
  assertNoLocalPaths(text, [dataDir, savesDir], 'GET 失败响应');
});

test('AC-B01g POST retry：有效记录被消化，remaining 归零且记录从磁盘删除', async (t) => {
  const dataDir = makeDataDir('recovery-retry-ok');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const name = '.import-recovery-retry-ok.json';
  writeRecord(savesDir, name, { version: 2, profileId: 'no-such-profile', files: ['gone-a.json', 'gone-b.json'], createdAt: 1 });

  const res = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
  const text = await res.text();
  assert.strictEqual(res.status, 200, text.slice(0, 300));
  const body = JSON.parse(text);
  assert.strictEqual(body.cleaned, 1, '目标全不存在 → 记录应被消化');
  assert.strictEqual(body.remaining, 0);
  assert.deepStrictEqual(body.kept, []);
  assert.ok(!fs.existsSync(path.join(savesDir, name)), '已消化的记录必须从磁盘删除');

  // 幂等：再点一次不产生副作用
  const again = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
  const againBody = await again.json();
  assert.strictEqual(againBody.cleaned, 0);
  assert.strictEqual(againBody.remaining, 0);
});

test('AC-B01h POST retry：损坏记录保留并如实上报 reason=corrupt', async (t) => {
  const dataDir = makeDataDir('recovery-retry-corrupt');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const name = '.import-recovery-retry-corrupt.json';
  fs.writeFileSync(path.join(savesDir, name), '{ not-json !!');

  const res = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
  const text = await res.text();
  assert.strictEqual(res.status, 200, text.slice(0, 300));
  const body = JSON.parse(text);
  assert.strictEqual(body.cleaned, 0);
  assert.strictEqual(body.remaining, 1);
  assert.strictEqual(body.kept.length, 1);
  assert.strictEqual(body.kept[0].reason, 'corrupt');
  assert.ok(fs.existsSync(path.join(savesDir, name)), '损坏记录必须保留');
  assertNoLocalPaths(text, [dataDir, savesDir], 'retry 响应');
});

test('AC-B01i POST retry：记录读不到时上报 unreadable，不得混入 corrupt', async (t) => {
  const dataDir = makeDataDir('recovery-retry-eacces');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  const name = '.import-recovery-retry-eacces.json';
  writeRecord(savesDir, name, { version: 2, profileId: 'p', files: [], createdAt: 1 });

  const realRead = fs.readFileSync;
  fs.readFileSync = function patchedRead(p, ...rest) {
    if (String(p).endsWith(name)) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });
    }
    return realRead.call(fs, p, ...rest);
  };
  let text;
  try {
    const res = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
    text = await res.text();
  } finally {
    fs.readFileSync = realRead;
  }

  const body = JSON.parse(text);
  assert.strictEqual(body.kept.length, 1, text.slice(0, 300));
  assert.strictEqual(body.kept[0].reason, 'unreadable');
  assert.ok(fs.existsSync(path.join(savesDir, name)), '读不到不等于已处理，记录必须保留');
  assertNoLocalPaths(text, [dataDir, savesDir], 'retry 响应');
});

test('AC-B01k 能解析但不是对象的记录（null／数组／字符串／数字）判为 corrupt，不得当成有效记录', async (t) => {
  const dataDir = makeDataDir('recovery-nonobject');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  const base = await serve(t, api);

  // 旧实现下这些记录会被当成「有效」：GET 报空字段；retry 则对 null 直接抛 TypeError、
  // 对字符串/数字静默删掉记录（把无法处理的残留当成已消化）。两条都必须收敛到 corrupt。
  const samples = { null: 'null', array: '[1,2]', string: '"text"', number: '42' };
  for (const [tag, text] of Object.entries(samples)) {
    fs.writeFileSync(path.join(savesDir, `.import-recovery-nonobj-${tag}.json`), text);
  }

  const res = await fetch(`${base}/api/import/recoveries`);
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.items.length, 4, JSON.stringify(body.items));
  for (const item of body.items) {
    assert.strictEqual(item.reason, 'corrupt', `${item.file} 必须判为 corrupt：${JSON.stringify(item)}`);
    assert.strictEqual(item.profileId, undefined, '非对象记录不得编造 profileId');
  }

  const retry = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
  const retryBody = await retry.json();
  assert.strictEqual(retryBody.cleaned, 0, '非对象记录不得被静默消化');
  assert.strictEqual(retryBody.remaining, 4);
  for (const item of retryBody.kept) assert.strictEqual(item.reason, 'corrupt');
  for (const tag of Object.keys(samples)) {
    assert.ok(fs.existsSync(path.join(savesDir, `.import-recovery-nonobj-${tag}.json`)), `${tag} 记录必须保留`);
  }
});

test('AC-B01j 权限不变：非回环来源且无管理会话时，GET 与 retry 都必须 401', async (t) => {
  const dataDir = makeDataDir('recovery-auth');
  let api = null;
  terminateAfter(t, () => api, dataDir);
  api = makeApiIn(dataDir);
  const savesDir = path.join(dataDir, 'saves');
  writeRecord(savesDir, '.import-recovery-auth.json', { version: 2, profileId: 'p', files: [], createdAt: 1 });

  api.auth.setEnabled(true); // 模拟局域网模式：非回环来源必须带管理会话
  t.after(() => api.auth.setEnabled(false));

  const get = await callApiDirect(api, 'GET', '/api/import/recoveries', { remoteAddress: '192.168.1.50' });
  assert.strictEqual(get.status, 401, `GET 必须拒绝未配对来源（实际 ${get.status}：${get.raw}）`);
  assert.strictEqual(get.body.auth, 'pairing');

  const retry = await callApiDirect(api, 'POST', '/api/import/recoveries/retry', { remoteAddress: '192.168.1.50' });
  assert.strictEqual(retry.status, 401, `retry 必须拒绝未配对来源（实际 ${retry.status}：${retry.raw}）`);
  assert.ok(fs.existsSync(path.join(savesDir, '.import-recovery-auth.json')), '被拒的请求不得产生任何副作用');

  // 回环来源在本机模式下仍然放行（旧行为保留）
  api.auth.setEnabled(false);
  const local = await callApiDirect(api, 'GET', '/api/import/recoveries', { remoteAddress: '127.0.0.1' });
  assert.strictEqual(local.status, 200, `回环来源必须放行（实际 ${local.status}：${local.raw}）`);
  assert.strictEqual(local.body.items.length, 1);
});
