/**
 * tmp-isolation-guard.test.js — NEW-17：测试进程不得写到"共享路径"
 *
 * ## 真实缺陷（既是假红来源，也是"测试污染检出目录"）
 * `src/api.js` 的构造用 `path.dirname(saveDir)` 推导档案侧路径：
 *   `ProfileStore` 根 `<dataDir>/profiles`、迁移游标 `<dataDir>/migrations`。
 * 测试若不传 `saveDir`，`saveDir` 就落到默认值 `<repo>/saves` ⇒ `dataDir = 仓库根`，于是
 * 一份**全机共享**的 `<repo>/profiles`、`<repo>/migrations` 成了所有测试进程的公共写点：
 *   · `node --test` 默认**并行跑文件**，多个进程同时 `tmp → rename` 同一个 `profiles/index.json`
 *     会间歇性 EPERM；迁移失败会被降级（`defaultProfileId = null`），依赖"当前有档案"的用例随之假红
 *     （"哪条用例先红"带随机性：它取决于谁抢输；本文件因此不去断言"某条特定用例会红"）；
 *   · 测试产物（默认档案、迁移游标、迁移备份）真的被写进检出目录，`git status` 看不见（已 ignore）。
 * 同形态的第二种写法是**固定临时路径**：`os.tmpdir()/<常量名>` —— 它在并行全量之间也是共享的。
 *
 * ## 本文件钉住的不变量（静态三条 + 动态一条）
 *   ① 每个 `new Api(` 必须显式传 `saveDir`（隔离不能再依赖"WW_DATA_DIR 恰好在 require 之前设好"）；
 *   ② 不得硬编码仓库数据目录（`__dirname,'..', '..','saves'|'profiles'|'migrations'`）；
 *   ③ `X.tmpdir()` 只能与 `mkdtemp` 同行（禁止把固定的 %TEMP% 子路径当数据根）；
 *   ④ **检出干净性（动态、确定性）**：把 `src/`+`scripts/`+`test/` 复制成一份"全新检出"（没有
 *      `profiles/`、`migrations/`、`saves/`），在私有 TEMP 沙箱里跑那几个曾经写仓库根的测试文件，
 *      跑完后这份检出的根目录**不得多出**任何数据目录。
 *      为什么必须是"全新检出"：仓库现在已有完整的迁移游标时，未隔离的 Api 构造**恰好**不再落盘
 *      （迁移步骤已 done）——只看现有仓库会漏检，必须用"没有游标的检出"才具备确定性。
 * ④ 的探针文件清单 = 修复前确实会写仓库根的那几个（api/save/keypool）；其余文件由 ①②③ 静态覆盖。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
// 测试文件清单的唯一实现（递归）：搬文件不会让本文件的静态检查静默失效
const { listTestFiles: listTestFilesIn } = require('../../../../scripts/checks/backend/test-discovery');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');
/** 本文件自身的仓库相对路径（静态检查要排除它：它自己提到 `new Api(` 与 `os.tmpdir()` 会自我命中） */
const SELF = 'test/backend/contracts/discovery-tmp/tmp-isolation-guard.test.js';
/** 仓库数据目录：SAVE_DIR=<repo>/saves，ProfileStore 根=<repo>/profiles，迁移游标=<repo>/migrations */
const DATA_DIRS = ['saves', 'profiles', 'migrations'];
/** 动态探针（按**文件名**给出）：修复前会因"不传 saveDir"把数据写进检出根的那几个测试文件 */
const CLEANLINESS_PROBE_NAMES = ['api.test.js', 'save.test.js', 'keypool.test.js'];

/**
 * 递归列出 `test/` 下所有 `*.test.js`，返回**仓库相对路径**（`/` 分隔，已排序）。
 *
 * BE-D03：旧实现是 `fs.readdirSync(TEST_DIR)`——**平铺**。测试一旦按领域移进子目录
 * （BE-B2/B3 要做的事），这三条静态检查就会**静默漏扫**子目录里的文件：
 * 守卫还在跑、还在报"通过"，但已经什么都没检查。
 * 现在委托给 `scripts/checks/backend/test-discovery.js` 的 `listTestFiles()`（唯一实现），
 * 由 `test/backend/contracts/test-discovery-contract.test.js` 用夹具证明它确实递归。
 * 本文件另有一条自检用例把"覆盖每一层"钉住（见文件末尾）。
 */
function listTestFiles() {
  return listTestFilesIn(ROOT).filter((rel) => rel !== SELF);
}

/** 读一份测试文件并统一成 LF（与 check-guards.js 同一口径：行号与注释判定不因 CRLF 漂移） */
function readTest(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n?/g, '\n');
}

/**
 * 把"按文件名给出的探针"解析成当前的仓库相对路径。
 * 找不到就**抛错**：说明探针文件被改名/删除了，守卫必须响亮地失败，而不是少跑一个探针还报绿。
 */
function resolveProbe(name) {
  const hit = listTestFiles().find((rel) => path.basename(rel) === name);
  if (!hit) throw new Error(`清理性探针 ${name} 在 test/ 下找不到（被改名或删除了？）：守卫不能静默少跑`);
  return hit;
}

const isCommentLine = (line) => /^\s*(?:\*|\/\/|\/\*)/.test(line || '');

/** 取出每个 `new Api(` 的参数文本（按括号配对）与行号 */
function apiCallSites(code) {
  const lines = code.split('\n');
  const calls = [];
  const re = /new\s+Api\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = open; i < code.length; i++) {
      const c = code[i];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { end = i; break; } }
    }
    const line = code.slice(0, m.index).split('\n').length;
    const lineStart = code.lastIndexOf('\n', m.index) + 1;
    const before = code.slice(lineStart, m.index);
    // 注释里的举例（行首/行尾注释、块注释内）与字符串里的标题（用例名里写 `new Api()`）都不是调用点
    const unescapedQuotes = (before.match(/(?<!\\)['"`]/g) || []).length;
    const comment = isCommentLine(lines[line - 1]) ||
      before.includes('//') ||
      (before.split('/*').length - 1) > (before.split('*/').length - 1) ||
      unescapedQuotes % 2 === 1;
    calls.push({ line, text: end > 0 ? code.slice(open, end + 1) : code.slice(open), comment });
  }
  return calls;
}

test('NEW-17：test/**/*.test.js 里每个 new Api(...) 必须显式传 saveDir（不传就写到仓库根，并行全量互抢）', () => {
  const offenders = [];
  for (const f of listTestFiles()) {
    for (const c of apiCallSites(readTest(f))) {
      if (c.comment) continue; // 注释/文档里举例的 `new Api()` 不是调用点
      if (/\bsaveDir\b/.test(c.text)) continue;
      offenders.push(`${f}:${c.line}`);
    }
  }
  assert.deepStrictEqual(offenders, [],
    `这些 Api 构造没传 saveDir：不传 → saveDir 落到默认 <repo>/saves，` +
    `dirname 推导出的 <repo>/profiles 与 <repo>/migrations 就成了全机共享写点（并行全量互相抢写 / 污染检出目录）：` +
    offenders.join('、'));
});

test('NEW-17：test/**/*.test.js 不得硬编码仓库数据目录（saves/profiles/migrations）', () => {
  const offenders = [];
  // 只认"从测试文件位置拼回仓库根"的写法；`<dataDir>/saves` 这类独占路径不受影响
  const repoJoin = /__dirname\s*,\s*(?:'\.\.'\s*,\s*)+'(?:saves|profiles|migrations)'/;
  for (const f of listTestFiles()) {
    readTest(f).split('\n').forEach((line, i) => {
      if (isCommentLine(line)) return;
      if (repoJoin.test(line)) offenders.push(`${f}:${i + 1}`);
    });
  }
  assert.deepStrictEqual(offenders, [],
    `这些位置直接指向仓库数据目录（并行全量下是所有进程的公共写点，且会污染真实数据）：${offenders.join('、')}`);
});

test('NEW-17：X.tmpdir() 只能与 mkdtemp 同行（禁止把固定的 %TEMP% 子路径当数据根）', () => {
  const offenders = [];
  const tmpdirCall = /(?:^|[^\w$])[\w$]*\.tmpdir\s*\(/;
  for (const f of listTestFiles()) {
    readTest(f).split('\n').forEach((line, i) => {
      if (isCommentLine(line)) return;
      if (!tmpdirCall.test(line)) return;
      if (/\bmkdtemp\w*\s*\(/.test(line)) return; // 独占：mkdtempSync(path.join(os.tmpdir(), 'x-'))
      offenders.push(`${f}:${i + 1}: ${line.trim().slice(0, 90)}`);
    });
  }
  assert.deepStrictEqual(offenders, [],
    `os.tmpdir() 下用常量名拼出的路径在并行全量之间是共享的（必须走 mkdtempSync 建独占目录）：${offenders.join('、')}`);
});

/** 复制一份"全新检出"：没有 profiles/、migrations/、saves/（= 迁移还没跑过的状态） */
function freshCheckout(dest) {
  for (const rel of ['src', 'scripts', 'test', 'content']) {
    fs.cpSync(path.join(ROOT, rel), path.join(dest, rel), { recursive: true });
  }
  // src 侧在**加载期**就要 require web/ai-cast（src/ai/personalities.js、src/names.js），
  // 但 web/ 下 22MB 是图片资产：只搬 .js，够加载即可（缺资产会让探针红，不会静默放过）
  fs.cpSync(path.join(ROOT, 'web'), path.join(dest, 'web'), {
    recursive: true,
    filter: (s) => fs.statSync(s).isDirectory() || s.endsWith('.js'),
  });
  for (const rel of ['package.json', 'release-version.json']) {
    const from = path.join(ROOT, rel);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dest, rel));
  }
  fs.mkdirSync(path.join(dest, 'node_modules'), { recursive: true }); // 零运行时依赖；占位避免向上找宿主 node_modules
}

test('NEW-17 守卫自身：静态检查必须覆盖 test/ 下的每一层（含子目录），且探针文件必须能找到', () => {
  // 独立枚举（不复用 listTestFiles）：两边必须逐字一致
  const independent = [];
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${e.name}`;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.name.endsWith('.test.js')) independent.push(rel);
    }
  };
  // 起点必须是**整个 test/ 树**：本文件现在住在 test/backend/contracts/ 里，
  // 只走自己的目录会拿"一个子目录"去比"全量清单"。
  walk(path.join(ROOT, 'test'), 'test');
  const expected = independent.filter((rel) => rel !== SELF).sort();
  assert.deepStrictEqual(listTestFiles(), expected,
    '静态检查的文件清单与"递归枚举 test/**/*.test.js"不一致：平铺 readdirSync 会让子目录里的文件静默漏扫');

  // 覆盖性：清单里必须真的出现过子目录条目（否则"递归"只是口号），且总数不为 0
  assert.ok(listTestFiles().length > 0, '一个测试文件都没列到，守卫等于没跑');
  if (expected.some((rel) => rel.split('/').length > 2)) {
    assert.ok(listTestFiles().some((rel) => rel.split('/').length > 2),
      '存在子目录里的测试文件，但清单里一个都没有 → 递归失效');
  }

  // 探针必须能按文件名解析到；解析不到就抛错（守卫不得静默少跑一个探针）
  for (const name of CLEANLINESS_PROBE_NAMES) {
    const rel = resolveProbe(name);
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `探针解析出的路径不存在：${rel}`);
  }
  assert.throws(() => resolveProbe('no-such-probe.test.js'), /找不到/, '解析不到的探针必须抛错');
});

test('NEW-17 检出干净性：在"全新检出"里跑那几个曾写仓库根的测试文件，检出根不得多出数据目录', () => {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-isolation-checkout-'));
  try {
    freshCheckout(sandboxRoot);
    const tempSandbox = path.join(sandboxRoot, 'tmp-sandbox');
    fs.mkdirSync(tempSandbox);
    const probeArgs = ['--test', ...CLEANLINESS_PROBE_NAMES.map(resolveProbe)];
    // ⚠ 必须删掉 NODE_TEST_CONTEXT：本文件自己是 node --test 的子进程，而该变量会让**孙进程**的
    // `node --test` 认为"我只是别人的测试子进程"→ 一个用例都不跑、直接 0 退出（实测：
    // 保留时 status=0 且输出 0 字节；删掉后才真的执行）。不删，这条检查就是**假绿**。
    const env = { ...process.env, TEMP: tempSandbox, TMP: tempSandbox, TMPDIR: tempSandbox };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, probeArgs, { cwd: sandboxRoot, encoding: 'utf8', timeout: 180000, env });
    const summary = (r.stdout || '').match(/^ℹ tests (\d+)$/m);
    // 先证明"真的跑了"：否则下面的"干净"可能是"什么都没跑"得出的
    assert.ok(summary && Number(summary[1]) > 0,
      `探针没有真的执行（拿不到 "ℹ tests N"）：status=${r.status}\n${(r.stdout || '').slice(0, 1200)}`);
    assert.strictEqual(r.status, 0,
      `探针文件在全新检出里没跑绿（先修它，别让干净性检查建立在"没跑起来"上）：` +
      `${CLEANLINESS_PROBE_NAMES.join('、')}\n${(r.stdout || '').split('\n').filter((l) => /^✖|^ℹ (tests|pass|fail)/.test(l)).join('\n')}`);
    // 检出根只允许有源码/测试/清单文件；出现数据目录就说明有测试把数据写到了检出里
    const leaked = DATA_DIRS.filter((d) => fs.existsSync(path.join(sandboxRoot, d)));
    assert.deepStrictEqual(leaked, [],
      `这些数据目录被测试写进了检出根（每个用例必须拿到自己的独占 dataDir）：${leaked.join('、')}`);
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
});
