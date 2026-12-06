'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Session = require('../../../../web/shared/model-config-session');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const config = () => ({ baseUrl: 'https://example.invalid/v1', model: 'test-model', hasKey: false, pace: 'standard', maxTokens: 8000, temperature: 0.8, contextBudget: 12000 });
const payload = () => ({ baseUrl: config().baseUrl, model: config().model, maxTokens: 8000, temperature: 0.8, contextBudget: 12000 });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('explicit diagnostic cancellation aborts its POST, preserves saved fields, releases lock and never auto-replays', async () => {
  for (const kind of ['test', 'probe']) {
    let sentSignal, posts = 0;
    const session = Session.create({ request: async (method, _url, _body, options) => {
      if (method === 'POST') {
        posts++; sentSignal = options.signal;
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(Error('stopped'), { status: 0, errorCode: 'FRONTEND_REQUEST_CANCELLED' })), { once: true }));
      }
      return method === 'PUT' ? { ok: true } : { ...config(), connectionStatus: { status: 'verified', revision: 7 } };
    } });
    await session.load(); const work = session[kind](payload()); await tick();
    assert.equal(session.snapshot().cancellable, true); assert.equal(session.cancel(), true);
    assert.equal(sentSignal.aborted, true); assert.equal(await work, false);
    assert.equal(session.snapshot().status, 'cancelled'); assert.equal(session.snapshot().busy, false);
    assert.equal(session.snapshot().config.model, config().model); assert.equal(posts, 1);
    assert.equal(session.snapshot().config.connectionStatus.status, kind === 'test' ? 'unverified' : 'verified');
    assert.equal(session.snapshot().config.connectionStatus.revision, 7);
    assert.equal(await session.save(payload()), true); assert.equal(posts, 1);
  }
});

test('closing an in-flight diagnostic aborts it and suppresses all late form emissions; saves cannot be cancelled', async () => {
  let signal, emissions = 0;
  const session = Session.create({ request: async (method, _url, _body, options) => {
    if (method === 'POST') { signal = options.signal; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Error('closed')), { once: true })); }
    return method === 'PUT' ? { ok: true } : config();
  }, onChange: () => emissions++ });
  await session.load(); const work = session.test(payload()); await tick(); const before = emissions;
  session.close(); assert.equal(signal.aborted, true); assert.equal(await work, false); assert.equal(emissions, before);
  const hold = deferred(), save = Session.create({ request: async method => method === 'PUT' ? hold.promise : config() });
  await save.load(); const saving = save.save(payload()); assert.equal(save.cancel(), false); assert.equal(save.snapshot().cancellable, false);
  hold.resolve({ ok: true }); assert.equal(await saving, true);
});

test('a transport ignoring cancellation cannot apply a late successful diagnostic result', async () => {
  const hold = deferred();
  const session = Session.create({ request: async method => method === 'GET' ? config() : method === 'PUT' ? { ok: true } : hold.promise });
  await session.load(); const work = session.test(payload()); await tick(); session.cancel();
  hold.resolve({ ok: true, connectionStatus: { status: 'verified' } });
  assert.equal(await work, false); assert.equal(session.snapshot().config.connectionStatus.status, 'unverified');
  assert.equal(session.snapshot().status, 'cancelled'); assert.equal(session.snapshot().result, null);
});

test('test success and failure adopt only authoritative connection evidence; reopening never triggers a repeat test', async () => {
  let answer = { ok: true, latencyMs: 3, connectionStatus: { status: 'verified', revision: 1, checkedAt: 123, latencyMs: 3 } };
  const requests = [];
  const session = Session.create({ request: async (method, url) => {
    requests.push([method, url]);
    if (method === 'POST') {
      if (!answer.ok) throw Object.assign(Error('upstream'), { status: 502, response: answer });
      return answer;
    }
    return method === 'PUT' ? { ok: true } : config();
  } });
  await session.load(); await session.test(payload());
  assert.equal(session.snapshot().config.connectionStatus.status, 'verified');
  answer = { ok: false, connectionStatus: { status: 'failed', revision: 1, checkedAt: 124, latencyMs: 4 } };
  assert.equal(await session.test(payload()), false);
  assert.equal(session.snapshot().config.connectionStatus.status, 'failed');
  assert.equal(requests.filter(r => r[0] === 'POST').length, 2);
});

test('a stale or lost test response cannot retain an earlier green status in the currently open form', async () => {
  const session = Session.create({ request: async method => {
    if (method === 'PUT') return { ok: true };
    if (method === 'POST') throw Object.assign(Error('stale'), { status: 409, response: { errorCode: 'CONFIG_VERIFICATION_STALE' } });
    return { ...config(), connectionStatus: { status: 'verified', latencyMs: 1, checkedAt: 123 } };
  } });
  await session.load(); assert.equal(session.snapshot().config.connectionStatus.status, 'verified');
  assert.equal(await session.test(payload()), false); assert.equal(session.snapshot().config.connectionStatus.status, 'unverified');
});

test('读取失败或无效成功体不会生成空配置，也不允许 PUT 或模型请求', async () => {
  for (const response of [null, {}, { baseUrl: 'x', model: 'y' }]) {
    const requests = [];
    const session = Session.create({ request: async (method, url) => { requests.push([method, url]); return response; } });
    assert.equal(await session.load(), false);
    assert.equal(session.snapshot().config, null);
    assert.equal(session.snapshot().status, 'loadError');
    assert.equal(await session.test(payload()), false);
    assert.deepEqual(requests, [['GET', '/api/config']]);
  }
  const session = Session.create({ request: async () => { throw Object.assign(new Error('读盘故障'), { status: 500 }); } });
  assert.equal(await session.load(), false);
  assert.equal(session.snapshot().status, 'loadError');
});

test('读取可以明确重试，但不会自动保存/测试/探测', async () => {
  let reads = 0;
  const session = Session.create({ request: async method => { assert.equal(method, 'GET'); return ++reads === 1 ? null : config(); } });
  assert.equal(await session.load(), false);
  assert.equal(await session.load(), true);
  assert.equal(session.snapshot().status, 'ready');
  assert.equal(reads, 2);
});

test('本地地址、模型及数值校验先于任何 PUT；0 温度不被默认值覆盖', async () => {
  assert.equal(Session.validate({ ...payload(), temperature: 0 }).temperature, 0);
  for (const patch of [{ baseUrl: 'javascript:alert(1)' }, { baseUrl: 'https://user:pass@example.invalid' }, { baseUrl: 'broken' }, { model: '' }, { temperature: NaN }, { temperature: 3 }, { maxTokens: 1 }, { maxTokens: 8000.5 }, { contextBudget: 2999 }]) {
    let calls = 0;
    const session = Session.create({ request: async () => { calls++; return config(); } });
    await session.load();
    assert.equal(await session.save({ ...payload(), ...patch }), false);
    assert.equal(calls, 1);
    assert.equal(session.snapshot().status, 'invalid');
  }
});

test('保存和验证分开：成功保存不谎报连接已验证，空密钥字段不生成清空请求', async () => {
  const requests = [];
  const session = Session.create({ request: async (method, url, body) => { requests.push([method, url, body]); return method === 'PUT' ? { ok: true } : config(); } });
  await session.load();
  assert.equal(await session.save(payload()), true);
  assert.equal(session.snapshot().status, 'saved');
  assert.equal(requests.length, 3);
  assert.equal(requests[1][2].apiKey, undefined);
  assert.equal(requests[1][2].apiKeys, undefined);
  assert.equal(requests.some(r => r[0] === 'POST'), false);
});

test('保存→回读→验证顺序固定；重复点击保存/测试/探测恰好一次物理请求', async () => {
  const hold = deferred(), requests = [], states = [];
  const session = Session.create({ request: async (method, url) => {
    requests.push([method, url]);
    if (method === 'PUT') { await hold.promise; return { ok: true }; }
    if (method === 'POST') return { ok: true, latencyMs: 42 };
    return config();
  }, onChange: v => states.push(v.status) });
  await session.load();
  const first = session.test(payload());
  assert.equal(session.snapshot().busy, true);
  assert.equal(await session.test(payload()), false);
  assert.equal(await session.save(payload()), false);
  assert.equal(await session.probe(payload()), false);
  hold.resolve(); assert.equal(await first, true);
  assert.deepEqual(requests.map(r => r[0]), ['GET', 'PUT', 'GET', 'POST']);
  assert.equal(session.snapshot().status, 'tested');
  assert.equal(session.snapshot().result.latencyMs, 42);
  session.edit(); assert.equal(session.snapshot().status, 'edited'); assert.equal(session.snapshot().result, null);
  assert.ok(states.includes('testing'));
});

test('保存未确认/网络失败/明确失败都不继续测试、不自动重发，区分未知结果', async () => {
  for (const response of ['network', 'denied', {}]) {
    const requests = [];
    const session = Session.create({ request: async method => {
      requests.push(method);
      if (method === 'GET') return config();
      if (response === 'network') throw new Error('disconnected');
      if (response === 'denied') throw Object.assign(new Error('not permitted'), { status: 403 });
      return response;
    } });
    await session.load(); assert.equal(await session.test(payload()), false);
    assert.equal(session.snapshot().status, response === 'denied' ? 'error' : 'saveUnknown');
    assert.deepEqual(requests, ['GET', 'PUT']);
    if (response !== 'denied') {
      assert.equal(await session.test(payload()), false, '未知保存必须先回读，不能再次写入并发验证');
      assert.deepEqual(requests, ['GET', 'PUT']);
    }
  }
});

test('保存已确认但回读失败：密钥只在确认后清空，不发验证请求', async () => {
  let reads = 0, cleared = 0, posts = 0;
  const session = Session.create({ request: async method => {
    if (method === 'GET') { if (++reads > 1) throw new Error('read failed'); return config(); }
    if (method === 'POST') posts++;
    return { ok: true };
  }, onSaved: () => cleared++ });
  await session.load();
  assert.equal(await session.test({ ...payload(), apiKey: 'DUMMY-TEST-NOT-A-KEY' }), false);
  assert.equal(session.snapshot().status, 'readbackError');
  assert.equal(cleared, 1); assert.equal(posts, 0);
  assert.equal(await session.test(payload()), false);
  assert.equal(JSON.stringify(session.snapshot()).includes('DUMMY-TEST-NOT-A-KEY'), false);
});

test('迟到保存不污染已关闭界面，也不在离开后追加有费用的测试/探测', async () => {
  for (const kind of ['test', 'probe']) {
    const hold = deferred(), requests = [], states = [];
    let clears = 0;
    const session = Session.create({ request: async method => { requests.push(method); if (method === 'PUT') { await hold.promise; return { ok: true }; } return config(); },
      onChange: v => states.push(v.status), onSaved: () => clears++ });
    await session.load(); const work = session[kind](payload());
    session.close(); const size = states.length;
    hold.resolve(); await work;
    assert.equal(states.length, size); assert.equal(clears, 0);
    assert.deepEqual(requests, ['GET', 'PUT', 'GET']);
    assert.equal(await session.save(payload()), false);
  }
});

test('关闭后重开：新表单等待旧写入结束再 GET，不读取旧版本或并发覆盖', async () => {
  const hold = deferred(), order = [];
  const old = Session.create({ request: async method => { if (method === 'PUT') { order.push('old-put'); await hold.promise; return { ok: true }; } order.push('old-get'); return config(); } });
  await old.load(); const write = old.save(payload()); old.close();
  const next = Session.create({ request: async method => { order.push('new-' + method); return config(); } });
  const read = next.load(); await Promise.resolve();
  assert.equal(order.includes('new-GET'), false);
  assert.equal(await next.save(payload()), false);
  hold.resolve(); await write; assert.equal(await read, true);
  assert.deepEqual(order, ['old-get', 'old-put', 'old-get', 'new-GET']);
});

test('探测只在显式操作后执行，先保存当前配置；失败释放锁并可手动重试', async () => {
  let probe = 0;
  const session = Session.create({ request: async (method, url, body) => {
    if (method === 'GET') return config();
    if (method === 'PUT') return { ok: true };
    assert.equal(url, '/api/config/probe'); assert.deepEqual(body, { max: 4 });
    if (++probe === 1) throw Object.assign(new Error('limited'), { status: 429 });
    return { ok: true, results: [{ index: 0, limit: 2 }], pool: { channels: 2 } };
  } });
  await session.load(); assert.equal(probe, 0);
  assert.equal(await session.probe(payload()), false); assert.equal(session.snapshot().busy, false);
  assert.equal(await session.probe(payload()), true); assert.equal(session.snapshot().status, 'probed');
});

test('无效验证成功体不计为已验证', async () => {
  const session = Session.create({ request: async method => method === 'GET' ? config() : method === 'PUT' ? { ok: true } : { ok: false, error: 'invalid response' } });
  await session.load(); assert.equal(await session.test(payload()), false);
  assert.equal(session.snapshot().status, 'error');
});

test('真实手机保存回调：无密钥的中文掩码占位不能进入英文 placeholder', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
  const callback = /onSaved\(saved\) \{([\s\S]*?)\n    \},/.exec(source);
  assert.ok(callback, '真实接线保存回调必须存在');
  const I18N = require('../../../../web/i18n');
  I18N.setLang('en-US');
  const fields = {};
  for (const id of ['#ms-key', '#ms-keys']) fields[id] = { value: 'UNSAVED-DUMMY', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } };
  const scope = { I18N, field: id => fields[id], baseline: '', readDraft: () => ({ model: 'test-model' }) };
  const save = vm.runInNewContext(`(function(saved) { ${callback[1]} })`, scope);
  try {
    save({ hasKey: false, apiKeyMasked: '(未设置)' });
    assert.equal(fields['#ms-key'].attrs.placeholder, 'Enter an API key');
    assert.equal(/\p{Script=Han}/u.test(fields['#ms-key'].attrs.placeholder), false);
    assert.equal(fields['#ms-key'].value, '');
    save({ hasKey: true, apiKeyMasked: 'test-****1234' });
    assert.equal(fields['#ms-key'].attrs.placeholder, 'Saved (test-****1234); leave blank to keep it');
    assert.equal(fields['#ms-keys'].value, '');
  } finally { I18N.setLang('zh-CN'); }
});
