'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { LlmScheduler } = require('../../../../src/ai/scheduling/scheduler');
const { Game } = require('../../../../src/engine/game/game');
const { BOARDS } = require('../../../../src/engine/rules/roles');
const context = require('../../../../src/ai/context/context');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeCfg(model = 'test-model') {
  return {
    baseUrl: 'https://mock.gateway.com/v1',
    apiKey: 'mock-key',
    model,
    modelFast: 'test-fast-model',
    retries: 0,
  };
}

test('AI01: 400 rejected reasoning_effort triggers protocol fallback to effort off without burning user retries', async () => {
  const cfg = makeCfg('reasoning-model-1');
  llm.resetEffortMode();
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 1) {
      assert.ok(body.reasoning_effort, '首次调用应携带 reasoning_effort');
      return new Response(JSON.stringify({
        error: {
          message: 'unrecognized parameter: reasoning_effort',
          type: 'invalid_request_error',
          param: 'reasoning_effort',
          code: 'unrecognized_parameter',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    assert.strictEqual(body.reasoning_effort, undefined, '降级后重试不应再携带 reasoning_effort');
    assert.strictEqual(body.thinking, undefined, '降级后重试不应携带 thinking');
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Success without effort' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const res = await llm.chatCompletion(cfg, [{ role: 'user', content: 'test' }], {
      scheduler: new LlmScheduler(),
      logger: silentLogger,
      effort: 'low',
      stream: false,
    });
    assert.strictEqual(calls, 2, '自适应降级应重试一次');
    assert.strictEqual(res.content, 'Success without effort');
    assert.strictEqual(res.effortRequested, 'low');
    assert.strictEqual(res.effortConfirmed, false, '被降级关闭后证实未生效');
    assert.strictEqual(res.effortCapability, 'off');
    assert.strictEqual(llm.currentEffortMode(cfg), 'off', '记录应持久化为 off');
  } finally {
    global.fetch = originalFetch;
    llm.resetEffortMode();
  }
});

test('AI01: 400 rejected max_tokens switches to max_completion_tokens protocol fallback', async () => {
  const cfg = makeCfg('o1-reasoning-model');
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 1) {
      assert.ok(body.max_tokens, '首次请求携带 max_tokens');
      return new Response(JSON.stringify({
        error: {
          message: 'Unsupported parameter: max_tokens is not supported with this model. Use max_completion_tokens instead.',
          type: 'invalid_request_error',
          param: 'max_tokens',
          code: 'unsupported_parameter',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    assert.strictEqual(body.max_tokens, undefined, '切换后不应再有 max_tokens');
    assert.ok(body.max_completion_tokens, '切换后应使用 max_completion_tokens');
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Success with max_completion_tokens' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const res = await llm.chatCompletion(cfg, [{ role: 'user', content: 'test' }], {
      scheduler: new LlmScheduler(),
      logger: silentLogger,
      stream: false,
    });
    assert.strictEqual(calls, 2);
    assert.strictEqual(res.content, 'Success with max_completion_tokens');
  } finally {
    global.fetch = originalFetch;
  }
});

test('AI01: effortRequested vs effortConfirmed reporting with reasoning tokens', async () => {
  const cfg = makeCfg('confirmed-model');
  llm.resetEffortMode();
  const originalFetch = global.fetch;

  try {
    // Case 1: Model accepts effort and returns reasoning tokens
    global.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Thought answer', reasoning_content: 'thinking here' } }],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 15 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    const res1 = await llm.chatCompletion(cfg, [{ role: 'user', content: 'test' }], {
      scheduler: new LlmScheduler(),
      logger: silentLogger,
      effort: 'medium',
      stream: false,
    });
    assert.strictEqual(res1.effortRequested, 'medium');
    assert.strictEqual(res1.effortConfirmed, true, '有 reasoningTokens 证明生效');
    assert.strictEqual(res1.reasoningTokens, 15);

    // Case 2: Model accepts request without error but returns 0 reasoning tokens and no reasoning text
    global.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Plain answer' } }],
      usage: { prompt_tokens: 20, completion_tokens: 10 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    const res2 = await llm.chatCompletion(cfg, [{ role: 'user', content: 'test' }], {
      scheduler: new LlmScheduler(),
      logger: silentLogger,
      effort: 'low',
      stream: false,
    });
    assert.strictEqual(res2.effortRequested, 'low');
    assert.strictEqual(res2.effortConfirmed, false, '无推理内容或推理 token 则未证实生效');
    assert.strictEqual(res2.reasoningTokens, 0);
  } finally {
    global.fetch = originalFetch;
    llm.resetEffortMode();
  }
});

test('AI01: main model and fast model capability isolation', async () => {
  const cfgMain = makeCfg('main-model');
  const cfgFast = makeCfg('fast-model');
  llm.resetEffortMode();
  const originalFetch = global.fetch;

  try {
    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.model === 'fast-model') {
        return new Response(JSON.stringify({
          error: { message: 'unrecognized parameter: reasoning_effort', param: 'reasoning_effort' },
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Main ok' } }],
        usage: { prompt_tokens: 5, completion_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    // Fast model fails with effort and downgrades
    try {
      await llm.chatCompletion(cfgFast, [{ role: 'user', content: 'test' }], {
        scheduler: new LlmScheduler(),
        logger: silentLogger,
        effort: 'low',
        stream: false,
      });
    } catch (_) {
      // Expected retry limit in test stub
    }

    assert.strictEqual(llm.currentEffortMode(cfgFast, 'fast-model'), 'off', '快模型应被降级');
    assert.strictEqual(llm.currentEffortMode(cfgMain, 'main-model'), 'supported', '主模型能力不受快模型污染');
  } finally {
    global.fetch = originalFetch;
    llm.resetEffortMode();
  }
});

test('AI01: English contentLocale produces English context assembly without Chinese structural leaks', () => {
  const g = new Game({
    id: 'ai01-en-test',
    seed: 42,
    board: BOARDS.adv12.roles,
    contentLocale: 'en-US',
    players: Array.from({ length: 12 }, (_, i) => ({ name: `Player_${i + 1}` })),
  });
  g.deal();
  g.started = true;
  g.day = 1;
  g.phase = 'speech';

  // Emit a few game events
  g.emit('phase', { phase: 'speech', day: 1, data: { title: 'Day 1 speeches' } });
  g.emit('speech', { actor: 1, data: { text: 'I am the Seer. Checked Seat 2, they are good.' } });
  g.emit('claim', { actor: 1, data: { kind: 'seer', subject: 2, value: 'good', day: 1 } });
  g.emit('deaths', { data: { deaths: [{ seat: 3, cause: 'wolf_kill' }] } });

  const player = g.player(2);
  const parts = context.assembleParts(g, player, { task: 'speech', candidates: [1, 3, 4] }, {});

  // Check taskText
  assert.match(parts.taskText, /^## Current task \(You are Seat 2\)/);
  assert.doesNotMatch(parts.taskText, /## 当前任务/);

  // Check snapshotText
  assert.match(parts.snapshotText, /\[Game Snapshot\] Current time: Day 1/);
  assert.match(parts.snapshotText, /Seats and status: Seat 1/);
  assert.match(parts.snapshotText, /What you know \(private\):/);
  assert.match(parts.snapshotText, /What you do not know \(do not assume\):/);
  assert.match(parts.snapshotText, /Public claims/);
  assert.match(parts.snapshotText, /claims Seat 2 is good/);

  // Check transcriptText
  assert.match(parts.transcriptText, /──── Day 1 Transcript ────/);
  assert.match(parts.transcriptText, /Seat 1/);

  // Structural text must have no Han character leaks
  const structuralWithoutPlayerSpeech = parts.snapshotText.replace(/Player_\d+/g, '');
  assert.doesNotMatch(structuralWithoutPlayerSpeech, /\p{Script=Han}/u, '快照结构中不应泄漏汉字');
});
