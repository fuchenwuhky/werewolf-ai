'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateCatalog } = require('../../../../scripts/check-rule-catalog');
const catalog = require('../../../../content/rules/catalog.json');
const sources = require('../../../../content/rules/sources.json');
const { BOARDS, ROLES } = require('../../../../src/engine/rules/roles');
const Rulebook = require('../../../../web/rulebook');
const clone = data => JSON.parse(JSON.stringify(data));

test('规则目录完整对应资料附件；没有把待核身份/板型伪开放', () => {
  assert.deepEqual(validateCatalog(), []);
  assert.equal(catalog.roles.filter(r => r.dealable !== false).length, 64);
  assert.equal(catalog.boards.length, 36);
  assert.equal(catalog.roles.filter(r => r.engineId).length, 17);
  assert.equal(Object.keys(BOARDS).length, 11);
  assert.equal(catalog.disputes.length, 10);
  assert.equal(ROLES.idiot.officialNameZh, '愚者');
  assert.ok(ROLES.idiot.aliasesZh.includes('白痴'));
  assert.equal(ROLES.admirer.officialNameZh, '孤独少女');
  assert.equal(BOARDS.crowhidden12.evidenceStatus, 'project_variant');
});

test('规则来源门禁拒绝无证、非官方来源、虚标和人数漂移', () => {
  const cases = [
    c => { c.roles[0].sourceIds = []; },
    c => { c.roles[0].sourceIds = ['unknown']; },
    c => { c.roles[0].status = 'implemented_partial'; },
    c => { c.boards[0].roles.wolf = 5; },
    c => { c.engineBoards.adv12.catalogId = 'quick10'; },
    c => { c.engineBoards.quick10.evidenceStatus = 'verified_composition'; },
    c => { c.roles.find(r => r.id === 'sheriff').dealable = true; },
    c => { c.boards.find(b => b.id === 'quick10').roles = { wolf: 3 }; },
    c => { c.boards[0].roles.sheriff = 1; },
    c => { c.checkedAt = 'unknown'; },
    c => { delete c.engineBoards.adv12; },
    c => { c.engineBoards.unknown = c.engineBoards.adv12; },
    c => { c.roles.push(c.roles[0]); },
    c => { c.boards.push(c.boards[0]); },
  ];
  for (const mutate of cases) {
    const c = clone(catalog); mutate(c);
    assert.ok(validateCatalog(c).length > 0, mutate.toString());
  }
  const e = clone(sources); e.sources[0].url = 'https://example.org/unofficial';
  assert.ok(validateCatalog(catalog, e).length > 0);
});

test('玩家规则书明确新旧范围、暗牌与未核交互，不继续声称全量官方兼容', () => {
  const text = JSON.stringify(Rulebook.SECTIONS);
  for (const expected of ['2026-10-01', '非网易官方出品', '其他狼人全出局后接刀', '不可连续两晚同目标', '默认关闭', '尚待补证']) assert.ok(text.includes(expected), expected);
  assert.equal(text.includes('死亡翻牌（翻牌公开）'), false);
});

test('规则目录随三种安装包复制，并进入制品逐文件核验清单', () => {
  const { sourceFiles } = require('../../../../scripts/verify-packages');
  const files = sourceFiles();
  for (const rel of ['content/rules/catalog.json', 'content/rules/sources.json']) assert.ok(files.includes(rel), rel);
  const desktop = require('../../../../desktop/package.json');
  assert.ok(desktop.build.extraResources.some(r => r.from === '../content' && r.to === 'server/content'));
  for (const name of ['build-app.js', 'build-win.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'scripts', name), 'utf8');
    assert.match(source, /'web', 'content'/, name);
  }
});
