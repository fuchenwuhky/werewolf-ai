'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Game } = require('../../../src/engine/game/game');
const { Api } = require('../../../src/api');
const { Agent } = require('../../../src/ai/agent/agent');
const { DecisionJournal, keyOf, contractOf } = require('../../../src/ai/context/journal');
const transfer = require('../../../src/profiles/transfer/transfer');
const Wizard = require('../../../web/shared/setup-wizard');
const prompts = require('../../../src/ai/agent/prompts/prompts');
const { wordCount, englishError, outputError } = require('../../../src/engine/render/output-language');
const { claimScan } = require('../../../src/engine/resolution/claims');
const { validatePayload, _internals } = require('../../../src/engine/phases/flow');
const { makeMockAgentFactory, auditIsolation } = require('../../../scripts/mock-agent');
const { runGame } = require('../../../src/engine/phases/flow');
const context = require('../../../src/ai/context/context');
const llm = require('../../../src/ai/gateway/llm/llm');
const { schemaFor } = require('../../../src/ai/agent/prompts/schemas');
const { makeDataDir, savesOf, terminateAfter, cleanupAfter } = require('../../helpers/helpers-tmpdir');
const log = { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {} };
const board = { wolf: 1, seer: 1, villager: 2 };
const players = () => Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}` }));
function game(extra = {}) {
  const g = new Game({ id: 'content-locale-case', board, players: players(), logger: log, stepPauseMs: 0, seed: 123, ...extra });
  ['wolf', 'seer', 'villager', 'villager'].forEach((role, i) => { g.players[i].role = role; });
  return g;
}
async function apiOf(t) {
  const dir = makeDataDir('ww-content-locale');
  const api = new Api({ config: { get: () => ({ apiKey: '', journal: false }), save() {} }, logger: log, saveDir: savesOf(dir) });
  terminateAfter(t, api, dir);
  await api._profileMigrationReady;
  return api;
}
async function create(api, body) {
  let result;
  const res = { writeHead(status) { this.status = status; }, end(raw) { result = { status: this.status, body: JSON.parse(raw) }; } };
  await api.createGame(res, { board, players: players(), mock: true, profileId: api.defaultProfileId, ...body });
  return result;
}

for (const locale of ['en-US', 'legacy']) {
  for (const inMemory of [true, false]) {
    test(`实际 API ${inMemory ? '暂停' : '磁盘'}恢复：${locale} 保留原局语言，当前档案英文不漂移`, async t => {
      const api = await apiOf(t);
      const made = await create(api, { contentLocale: locale === 'legacy' ? 'zh-CN' : locale });
      const entry = api.games.get(made.body.gameId); const g = entry.game;
      g.started = true; g.day = 1; g.phase = 'night'; g.markAnchor('night');
      if (locale === 'legacy') delete g._anchor.contentLocale;
      g.paused = { kind: 'user', code: 'fixture', message: 'Fixture pause.' };
      assert.equal(await api.saveGame(entry, { force: true }), true);
      const profile = api.profiles.get(api.defaultProfileId);
      await api.profiles.update(profile.id, { expectedRevision: profile.revision, preferences: { uiLocale: 'en-US' } });
      let driven = 0;
      t.mock.method(api, '_drive', (_entry, nextPhase) => { driven++; assert.equal(nextPhase, 'night'); });
      let result;
      const res = { writeHead(status) { this.status = status; }, end(raw) { result = { status: this.status, body: JSON.parse(raw) }; } };
      if (inMemory) api.resumePaused(res, entry, { token: entry.tokens.player || entry.tokens.god });
      else {
        api.games.delete(g.id);
        if (locale === 'legacy') {
          const file = path.join(api.saveDir, g.id + '.json'); const doc = JSON.parse(fs.readFileSync(file));
          delete doc.game.contentLocale; fs.writeFileSync(file, JSON.stringify(doc));
        }
        api.resumeGame(res, { id: g.id, tokens: entry.tokens }, { token: entry.tokens.player || entry.tokens.god });
      }
      assert.equal(result.status, 200);
      assert.equal(result.body.contentLocale, locale === 'legacy' ? 'zh-CN' : 'en-US');
      assert.equal(api.games.get(g.id).game.contentLocale, result.body.contentLocale);
      assert.equal(driven, 1);
      assert.equal(result.body.playerToken === entry.tokens.player, inMemory, 'only disk restore rotates credentials');
    });
  }
}

test('局语言规范化后不可变，存档与锚点往返，界面语言不改变它', () => {
  const g = game({ contentLocale: 'en' });
  assert.equal(g.contentLocale, 'en-US');
  assert.throws(() => { g.contentLocale = 'zh-CN'; }, TypeError);
  g.uiLocale = 'zh-CN';
  g.markAnchor('night');
  assert.equal(g.toJSON().contentLocale, 'en-US');
  const restored = Game.fromJSON(JSON.parse(JSON.stringify(g._anchor)), { logger: log });
  assert.equal(restored.contentLocale, 'en-US');
  assert.deepEqual(restored.events, g.events);
  for (const value of ['fr', '', null, {}, 123]) assert.throws(() => game({ contentLocale: value }), /locale/i);
});

test('旧局缺字段按原中文解释，恢复不能继承当前 UI 或档案语言', () => {
  const old = game().toJSON(); delete old.contentLocale;
  assert.equal(Game.fromJSON(old, { uiLocale: 'en-US', contentLocale: 'en-US', logger: log }).contentLocale, 'zh-CN');
  assert.equal(game().contentLocale, 'zh-CN');
  assert.throws(() => Game.fromJSON({ ...old, contentLocale: 'future-locale' }), /locale/i);
});

test('建局默认继承所属档案语言，显式选择优先；改变档案不改旧局', async t => {
  const api = await apiOf(t);
  const p = api.profiles.get(api.defaultProfileId);
  await api.profiles.update(p.id, { expectedRevision: p.revision, preferences: { uiLocale: 'en-US' } });
  const first = await create(api, {});
  assert.equal(first.status, 200);
  assert.equal(first.body.contentLocale, 'en-US');
  const entry = api.games.get(first.body.gameId);
  assert.equal(api.buildView(entry, 'god', 0).contentLocale, 'en-US');
  const disk = JSON.parse(fs.readFileSync(path.join(api.saveDir, entry.game.id + '.json')));
  assert.equal(disk.game.contentLocale, 'en-US');
  const now = api.profiles.get(p.id);
  await api.profiles.update(p.id, { expectedRevision: now.revision, preferences: { uiLocale: 'zh-CN' } });
  assert.equal(entry.game.contentLocale, 'en-US');
  const second = await create(api, { contentLocale: 'zh' });
  assert.equal(second.body.contentLocale, 'zh-CN');
  const before = api.games.size;
  const bad = await create(api, { contentLocale: 'fr-FR' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'CONTENT_LOCALE_INVALID');
  assert.equal(api.games.size, before, 'invalid language must not create a hidden match');
});

test('旧客户端迁移兼容模式无默认档案时不读取空 UUID，局语言默认中文或显式选择', async t => {
  const api = await apiOf(t); api.defaultProfileId = null;
  const fallback = await create(api, { profileId: undefined });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.contentLocale, 'zh-CN');
  assert.equal(api.games.get(fallback.body.gameId).ownerProfileId, null);
  const english = await create(api, { profileId: undefined, contentLocale: 'en-US' });
  assert.equal(english.status, 200);
  assert.equal(english.body.contentLocale, 'en-US');
});

test('导入语言逐局校验，旧包中文兼容，导入再导出保留局语言而非新档案偏好', async t => {
  const api = await apiOf(t);
  const en = { ...game({ contentLocale: 'en-US' }).toJSON(), finished: true };
  const old = { ...en, id: 'old-chinese' }; delete old.contentLocale;
  const pkg = { manifest: { exportVersion: 1 }, profile: { nickname: 'Language import', avatarId: 'scholar', preferences: { uiLocale: 'en-US' } }, games: [en, old], notes: {} };
  assert.throws(() => transfer.validateImportPackage({ ...pkg, games: [en, { ...old, contentLocale: 'fr' }] }), /contentLocale/);
  const result = await api.importApplyRes(pkg);
  assert.equal(result.status, 200);
  const exported = transfer.collectExportableGames(api.saveDir, result.body.profileId, { strict: true });
  assert.deepEqual(exported.map(g => g.contentLocale).sort(), ['en-US', 'zh-CN']);
  assert.ok(exported.every(g => g.id !== en.id && g.id !== old.id));
});

test('损坏的局语言不能在导出时伪装为中文，严格导出明确失败', t => {
  const dir = makeDataDir('ww-locale-export-invalid'); cleanupAfter(t, dir);
  fs.writeFileSync(path.join(savesOf(dir), 'bad-locale.json'), JSON.stringify({ ownerProfileId: 'A',
    game: { ...game().toJSON(), finished: true, contentLocale: 'unsupported' } }));
  assert.throws(() => transfer.collectExportableGames(savesOf(dir), 'A', { strict: true }), error => error.code === 500 && /contentLocale/.test(error.message));
  assert.deepEqual(transfer.collectExportableGames(savesOf(dir), 'A'), []);
});

test('journal 中文 key 与旧 p1 字节相同，英文隔离，不用清空旧已提交决策', () => {
  const point = { gameId: 'g1', day: 1, phase: 'day', seq: 5, seat: 3, task: 'speech', variant: '' };
  const old = crypto.createHash('sha1').update(['p1', 'g1', 1, 'day', 5, 3, 'speech', ''].join('\u0001')).digest('hex').slice(0, 24);
  assert.equal(keyOf(point), old);
  assert.equal(keyOf({ ...point, contentLocale: 'zh-CN' }), old);
  assert.notEqual(keyOf({ ...point, contentLocale: 'en-US' }), old);
  assert.equal(keyOf({ ...point, contentLocale: 'en' }), keyOf({ ...point, contentLocale: 'en-US' }));
});

test('英文局恢复命中已封存的原语言 journal，不因界面切换重新调用模型', async t => {
  t.mock.method(require('../../../src/ai/gateway/llm/llm'), 'chatCompletion', async () => assert.fail('sealed history must not reach a provider'));
  const dir = makeDataDir('ww-content-journal'); cleanupAfter(t, dir);
  const g = game({ contentLocale: 'en-US' }); g.started = true; g.day = 1; g.phase = 'day';
  const journal = new DecisionJournal(path.join(dir, 'journal'));
  const point = { gameId: g.id, day: g.day, phase: g.phase, seq: g.seq, seat: 3, task: 'speech', contentLocale: 'en-US' };
  const payload = { text: 'I need evidence before choosing a side.' };
  journal.record(g.id, keyOf(point), { payload, usage: { promptTokens: 100, completionTokens: 20 }, compatibility: contractOf(g, 'fixture') });
  journal.commit(g.id, keyOf(point));
  const restored = Game.fromJSON(g.toJSON(), { logger: log }); restored.uiLocale = 'zh-CN';
  const agent = new Agent(restored.player(3), restored, { apiKey: '', contextBudget: 12000 }, log, null, new DecisionJournal(journal.dir));
  assert.deepEqual(await agent.decide({ task: 'speech' }), payload);
  assert.equal(restored.llmStats.calls, 0);
  assert.equal(restored.llmStats.journalHits, 1);
});

test('向导按档案存局语言，冻结和提交后切 UI 不漂移，旧草稿继承初始 UI', async () => {
  const mem = new Map(); const storage = { getItem: k => mem.get(k) || null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k) };
  const a = Wizard.createWizard({ storage, profileId: 'A', locale: 'en-US' });
  assert.equal(a.snapshot().contentLocale, 'en-US');
  a.set({ contentLocale: 'zh-CN' }).goTo(4);
  assert.equal(Wizard.createWizard({ storage, profileId: 'A', locale: 'en-US' }).snapshot().contentLocale, 'zh-CN');
  assert.equal(Wizard.createWizard({ storage, profileId: 'B', locale: 'en-US' }).snapshot().contentLocale, 'en-US');
  assert.throws(() => a.set({ contentLocale: 'fr' }), /locale/i);
  const frozen = a.freeze(); a.set({ contentLocale: 'en-US' });
  assert.equal(frozen.contentLocale, 'zh-CN');
  a.freeze();
  const out = await a.commit({ hasApiKey: false, locale: 'zh-CN', create: async p => { assert.equal(p.contentLocale, 'en-US'); a.set({ contentLocale: 'zh-CN' }); return { gameId: 'made', godToken: 'fixture-god', ownerProfileId: p.profileId, mock: true, contentLocale: p.contentLocale }; } });
  assert.equal(out.allowed, true);
  assert.equal(a.frozen.contentLocale, 'en-US');
  const rows = Wizard.summarize(a.snapshot(), { locale: 'en-US' });
  assert.match(rows.find(r => r.key === 'language').text, /English/);
});

test('所有任务英文指令无中文，合法动作和竞选时间线与当前轮次对齐', () => {
  const g = game({ contentLocale: 'en-US' }); g.day = 1; g.phase = 'election';
  for (const role of ['wolf', 'whitewolfking', 'seer']) {
    const player = g.player(1); player.role = role;
    for (const task of Object.keys(_internals.TASK_VALIDATORS)) {
      for (const flag of [false, true]) {
        const req = { task, candidates: [2, 3, 4], allowNone: flag, canExplode: flag, canWithdraw: flag, speechOrder: [1, 2, 3],
          speechRound: flag ? 'campaign' : 'sheriff_pk', extra: { canAntidote: flag, killTarget: 3, selfSaveAllowed: flag, canPoison: flag } };
        const text = prompts.taskInstruction(g, player, req);
        assert.equal(/\p{Script=Han}/u.test(text), false, `${role}/${task}`);
        assert.match(text, /English/);
        if (task === 'sheriff_speech') {
          assert.match(text, /have NOT happened|has NOT happened/);
          assert.match(text, /before the first check/);
          if (role === 'wolf') assert.match(text, /Wolves may bluff a role or a check/);
        }
      }
    }
  }
  const common = prompts.buildCommonPrompt(g);
  assert.match(common, /Speak English only/);
  assert.equal(common.includes('全程中文'), false);
  assert.ok(prompts.buildCommonPrompt(game()).includes('全程中文'), 'legacy Chinese prompt is unchanged');
  assert.match(prompts.reflectionInstruction(g, g.player(3), 1, 'Seat 2 made a claim.'), /at most 200 words/);
  assert.match(prompts.lessonInstruction(g, g.player(3), 'past beliefs'), /at most 50 words/);
});

test('英文输出语言/词数校验在落盘前执行，不截半句，原文人类输入保留', () => {
  const g = game({ contentLocale: 'en-US' });
  const req = { task: 'speech' };
  assert.equal(validatePayload('speech', { text: '我是预言家' }, req, g, 3).ok, false);
  assert.equal(validatePayload('speech', { text: '1234' }, req, g, 3).ok, false);
  const long = Array(100).fill('evidence').join(' ') + '.';
  const result = validatePayload('speech', { text: long }, req, g, 3);
  assert.equal(result.value.text, long, 'English is word-limited, not chopped at the old Chinese character cap');
  assert.match(englishError(Array(121).fill('word').join(' ')), /120/);
  assert.match(englishError('a'.repeat(2401)), /120/);
  assert.equal(wordCount("I’m checking well-known evidence."), 4);
  assert.equal(outputError('zh-CN', 'speech', { text: '中文' }), null);
  assert.equal(outputError('en-US', 'vote', { target: 2 }), null);
  assert.match(outputError('en-US', 'wolf_chat', { text: Array(81).fill('word').join(' ') }), /80/);
  const wolfStatement = Array(70).fill('evidence').join(' ') + '.';
  assert.equal(validatePayload('wolf_say', { text: wolfStatement }, { task: 'wolf_say' }, g, 3).value.text, wolfStatement);
  g.player(3).isHuman = true;
  assert.equal(validatePayload('speech', { text: '中文原文' }, req, g, 3).value.text, '中文原文');
});

test('英文提示词的关闭技能示例与现行严格 Schema 完全同字段，不制造格式重试', () => {
  const g = game({ contentLocale: 'en-US' });
  for (const task of ['speech', 'pk_speech', 'sheriff_speech', 'duel_check', 'explode_check']) {
    const req = { task, candidates: [2, 3, 4], canWithdraw: false };
    const prompt = prompts.taskInstruction(g, g.player(1), req);
    const sample = JSON.parse(/Return (\{[^\n]+?\}) (?:unless|to decline)/.exec(prompt)[1]);
    const schema = schemaFor(task, req, { aliveSeats: g.aliveSeats(), seat: 1,
      decisionEvidence: require('../../../src/ai/agent/decision/decision-evidence').build(g, g.player(1), req) }).json_schema.schema;
    assert.deepEqual(Object.keys(sample).sort(), schema.required.slice().sort(), task);
    for (const [key, value] of Object.entries(sample)) {
      const property = schema.properties[key];
      assert.equal(Array.isArray(value) ? 'array' : typeof value === 'number' ? 'integer' : typeof value, property.type, `${task}/${key}`);
      if (property.enum) assert.ok(property.enum.includes(value), `${task}/${key}`);
    }
    assert.equal(validatePayload(task, { ...sample, text: 'I need evidence before making a decision.' }, req, g, 1).ok, true);
  }
});

test('英文自称和明确查验/用药与中文使用相同账本，否定/假设/转述不当事实', () => {
  const claims = claimScan("I'm a Seer. I checked seat 2 as good. I checked player 4 as wolf. I saved seat 3. I poisoned player 2.", 4);
  assert.deepEqual(claims.map(c => [c.kind, c.subject, c.value]), [
    ['seer', 0, 'self'], ['seer', 2, 'good'], ['seer', 4, 'wolf'], ['witch', 3, 'save'], ['witch', 2, 'poison']]);
  for (const sentence of ["I am not the Seer.", 'If I am the Seer, I checked seat 2 as wolf.', 'Seat 2 said "I am the Seer."',
    'They said I checked seat 2 as wolf.', 'I think seat 2 is a wolf.', 'I checked seat 23 as good.', 'I did not save seat 2.']) {
    assert.deepEqual(claimScan(sentence, 4), [], sentence);
  }
  assert.equal(claimScan('我是预言家，2号金水', 4).length, 2);
});

test('英文模型连续输出中文时只有有界补救，明确降级且绝不落入公开发言', async () => {
  const g = game({ contentLocale: 'en-US' }); let calls = 0;
  g.ask = async () => { calls++; return { text: '不应展示的中文' }; };
  const result = await _internals.askValidated(g, 3, { task: 'speech' }, { fallback: () => ({ text: '旧中文兜底' }) });
  assert.equal(calls, 2);
  assert.equal(result.degraded, true);
  assert.match(result.text, /cannot provide a verified statement/);
  assert.ok(g.events.some(e => e.type === 'ai_status' && e.data.status === 'degraded'));
  assert.equal(g.events.filter(e => e.type === 'speech').length, 0);
});

test('英文反思兜底只用该座位已过滤的结构事实，不携带别人的私密信息或自由原文', () => {
  const g = game({ contentLocale: 'en-US' }); g.day = 1;
  g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 1, result: 'wolf', text: '秘密中文' } });
  const observer = context.skeletonDigest(g, context.aggregate(g, g.player(3)), 1);
  assert.equal(observer.includes('seer_check'), false);
  const mine = context.skeletonDigest(g, context.aggregate(g, g.player(2)), 1);
  assert.match(mine, /seer_check/);
  assert.match(mine, /wolf/);
  assert.equal(/\p{Script=Han}/u.test(mine), false);
  assert.equal(mine.includes('text'), false);
});

test('英文真实 Agent 的流式缓冲不泄露半成品，最终有效输出才进入校验', async t => {
  const g = game({ contentLocale: 'en-US' }); g.day = 1; g.phase = 'day';
  const payload = { text: 'I need concrete evidence before choosing a side. Seat 2, explain your latest claim.', intent: 'question', evidenceIds: [] };
  let calls = 0;
  t.mock.method(llm, 'chatCompletion', async (_cfg, _messages, options) => {
    calls++; options.onStart();
    options.onDelta({ content: '{"text":"不应公开的中文', reasoning: 'private reasoning' });
    const live = g.liveFor(1);
    assert.equal(live.status, 'thinking');
    assert.equal(live.text, '');
    assert.equal(live.reasoning, undefined);
    assert.equal(g.liveFor('god').text, '');
    options.onDelta({ content: ' partial JSON and unfinished sentence' });
    assert.equal(g.liveFor(1).text, '');
    return { content: JSON.stringify(payload), reasoning: 'Private reasoning must stay private.',
      usage: { promptTokens: 100, cachedTokens: 0, completionTokens: 20 }, streamed: true };
  });
  const agent = new Agent(g.player(3), g, { contextBudget: 12000 }, log);
  const answer = await agent.decide({ task: 'speech' });
  assert.equal(calls, 1);
  assert.deepEqual(answer, payload);
  assert.equal(validatePayload('speech', answer, { task: 'speech' }, g, 3).ok, true);
  assert.equal(g.lives.size, 0);
  assert.equal(g.visibleEvents(1, 0).some(event => event.type === 'ai_reasoning'), false);
  assert.equal(g.events.filter(event => event.type === 'speech').length, 0, 'Agent does not commit a speech before flow validation');
});

test('英文反思拒绝中文/过长纪要，拒绝其怀疑度，合格英文不按中文字数截断；经验同样限语种', async t => {
  const g = game({ contentLocale: 'en-US' }); g.day = 2;
  g.emit('speech', { actor: 2, data: { text: 'Source record.' } });
  let reply;
  t.mock.method(llm, 'chatCompletion', async () => ({ content: JSON.stringify(reply),
    usage: { promptTokens: 100, cachedTokens: 0, completionTokens: 20 } }));
  const agent = new Agent(g.player(3), g, { digestMinEvents: 0 }, log);
  reply = { summary: '不合格的中文总结', suspicion: { 2: 99 } };
  const fallback = await agent._reflectDay(1);
  assert.match(fallback, /factual fallback/);
  assert.doesNotMatch(fallback, /\p{Script=Han}/u);
  assert.deepEqual(agent.suspicion, {});
  reply = { summary: Array(201).fill('word').join(' '), suspicion: { 2: 99 } };
  assert.match(await agent._reflectDay(1), /factual fallback/);
  assert.deepEqual(agent.suspicion, {});
  const summary = Array(140).fill('evidence').join(' ') + '.';
  reply = { summary, suspicion: { 2: 12 } };
  assert.equal(await agent._reflectDay(1), summary);
  assert.equal(agent.suspicion[2], 12);
  reply = { lessons: ['中文不入库', 'Treat claims as claims until supported by visible evidence.', Array(51).fill('word').join(' ')] };
  assert.deepEqual((await agent.generateLessons()).map(item => item.text), ['Treat claims as claims until supported by visible evidence.']);
});

test('英文 Mock 完整局的公开和狼聊发言均为英文，信息隔离仍过审计', async () => {
  const g = game({ contentLocale: 'en-US', agentFactory: makeMockAgentFactory(() => 0.7, { runRate: 0, explodeRate: 0 }) });
  await runGame(g);
  assert.equal(g.finished, true);
  const speech = g.events.filter(e => e.type === 'speech' || e.type === 'wolf_chat');
  assert.ok(speech.length > 0);
  assert.ok(speech.every(e => !/\p{Script=Han}/u.test(e.data.text || '')));
  assert.deepEqual(auditIsolation(g), []);
});
