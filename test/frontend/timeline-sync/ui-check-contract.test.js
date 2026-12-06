'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'ui-check.js'), 'utf8');
const implementation = /function pagePredicateResult\(value\) \{[\s\S]*?\n\}/.exec(source)?.[0];
assert.ok(implementation, 'Use the actual browser predicate normalization, not a test replica');
const normalize = vm.runInNewContext(`(${implementation})`);

test('browser acceptance cannot treat a failed diagnostic object as truthy success', () => {
  assert.equal(normalize({ ok: false, panelW: 0 }).ok, false);
  assert.equal(normalize({ ok: false, reason: 'no-panel' }).reason, 'no-panel');
  assert.equal(normalize({ ok: 'false' }).ok, false);
  assert.equal(normalize({ ok: 1 }).ok, false);
});

test('browser acceptance preserves successful measurements and ordinary boolean predicates', () => {
  const result = normalize({ ok: true, panelW: 390, panelH: 520 });
  assert.equal(result.ok, true);
  assert.equal(result.panelW, 390);
  assert.equal(result.panelH, 520);
  for (const value of [false, null, undefined, 0, '']) assert.equal(normalize(value).ok, false);
  for (const value of [true, 1, 'rendered']) assert.equal(normalize(value).ok, true);
});

test('all page waits use the diagnostic-aware implementation; strict inventory and native dialog checks remain', () => {
  assert.match(source, /pagePredicateResult\.toString\(\)/);
  assert.doesNotMatch(source, /return \{ ok: !!\(\$\{expr\}\) \}/);
  assert.match(source, /b\.dialogs\.slice\(dialogMark\)/);
  assert.match(source, /pre\.confirms === 0/);
  assert.match(source, /reportUnexecuted\('严格模式附加：'\)/);
  assert.match(source, /R01：请求体里\*\*带\*\*了 pendingId/);
});

test('trash acceptance establishes its requested language and uses native, language-independent back controls', () => {
  const section = source.slice(source.indexOf("log('\\n=== 档案回收区（删除后可恢复）===');"), source.indexOf("log('\\n=== 手机版"));
  assert.ok(section.length > 0);
  assert.match(section, /document\.documentElement\.lang === 'zh-CN'/);
  assert.match(section, /b\.realClick\('#btn-lang'\)/);
  assert.match(source, /b\.realClick\('#modal-root \[data-i18n="trash\.back"\]'\)/);
  assert.match(source, /b\.realClick\('#m-sheet \[data-i18n="trash\.back"\]'\)/);
  assert.doesNotMatch(source, /find\(\(x\) => \/返回档案列表\/\.test\(x\.textContent\)\)\?\.click\(\)/);
});

test('the actual network recorder counts only POST game creation, without retaining its sensitive body', () => {
  const method = /  _noteRequest\(p\) \{[\s\S]*?\n  \}/.exec(source)?.[0];
  assert.ok(method);
  const recorder = vm.runInNewContext(`({ ${method}, creationCount: 0, netReqs: [] })`);
  const send = (url, verb = 'POST') => recorder._noteRequest({ requestId: 'qa', request: { url, method: verb, postData: 'DO_NOT_STORE_CONFIG' } });
  send('http://127.0.0.1/api/games');
  send('http://127.0.0.1/api/games?test=1');
  send('http://127.0.0.1/api/games', 'GET');
  send('http://127.0.0.1/api/games/qa/resume');
  send('http://127.0.0.1/api/games/qa/view', 'GET');
  assert.equal(recorder.creationCount, 2);
  assert.equal(recorder.netReqs.length, 0);
  assert.ok(!JSON.stringify(recorder).includes('DO_NOT_STORE_CONFIG'));
  send('http://127.0.0.1/api/games/qa/action');
  assert.equal(recorder.creationCount, 2);
  assert.equal(recorder.netReqs.length, 1, 'Existing pendingId request evidence must remain available');
});

test('full acceptance uses real four-step clicks and network evidence, and checks privacy before reveal', () => {
  assert.doesNotMatch(source, /runThreeStepStart/);
  assert.match(source, /const runFourStepStart/);
  assert.match(source, /b\.realClick\('#wizard-mode-mock'\)/);
  assert.match(source, /counts\.every\(n => n === 0\)/);
  assert.match(source, /b\.creationCount - requestMark === 1/);
  assert.match(source, /flip\.frontEmpty/);
  assert.match(source, /flipFrames\.frontSize/);
});

test('actual native click waits for settled geometry and never dispatches into inert, disabled or moving controls', async () => {
  const method = /  async realClick\(sel\) \{[\s\S]*?\n  \}/.exec(source)?.[0];
  assert.ok(method);
  for (const kind of ['settles', 'inert', 'disabled', 'moving']) {
    let time = 0, measures = 0;
    const sent = [], control = { isConnected: true, disabled: kind === 'disabled', contains: () => false,
      scrollIntoView: () => {}, closest: () => kind === 'inert' ? {} : null,
      getBoundingClientRect() {
        measures++;
        const x = kind === 'moving' ? measures : Math.min(measures, 3);
        return { x, y: 20, left: x, top: 20, width: 100, height: 48 };
      },
    };
    const pageScope = vm.createContext({ performance: { now: () => time },
      requestAnimationFrame: callback => { time += 20; callback(); }, innerWidth: 1440, innerHeight: 900,
      document: { querySelector: () => control, elementFromPoint: () => control },
      getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    });
    const browser = vm.runInNewContext(`({ ${method} })`);
    browser.eval = expr => vm.runInContext(expr, pageScope);
    browser.send = async (name, params) => sent.push({ name, params, time });
    const result = await browser.realClick('#qa');
    if (kind === 'settles') {
      assert.equal(result, 'OK'); assert.equal(sent.length, 3);
      assert.ok(sent[0].time >= 220, '150 ms stability starts after the final geometry change');
      assert.ok(sent.every(event => event.params.x === 53));
    } else {
      assert.match(result, /^NOT_CLICKABLE:/); assert.equal(sent.length, 0, kind);
    }
  }
});
