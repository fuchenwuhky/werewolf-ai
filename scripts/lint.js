#!/usr/bin/env node
/**
 * lint.js — 零依赖的项目不变量检查。
 *
 * 为什么不用 ESLint 为主：这个仓库存放的是**架构约束**，而不是风格偏好。
 * 下面每条规则都对应一个真实踩过的坑或硬约束，ESLint 的任何内置规则都覆盖不到：
 *
 *   syntax            每个文件能解析（第 8 轮就有一个 `attempt is not defined` 是靠测试才发现的）
 *   no-runtime-deps   运行时零依赖：只允许相对路径与 Node 内建模块
 *   engine-rng        src/engine 里不许出现 `Math.random()`——一旦有，断点重放就会错位，
 *                     决策 journal 永不命中（P1-1/P1-2 的前提）
 *   no-parallel-llm   src/ai 里不许用 Promise.all/race——硬约束是 1 API Key = 1 并发
 *   api-no-sync-write src/api.js 里不许有同步写——4 秒一次的全量 writeFileSync 会阻塞事件循环（P1-3）
 *   no-console        src 里不许直接 console（必须走 logger，否则前端看不到）
 *   engine-no-ai      src/engine 是纯逻辑层，不许依赖 AI 层（靠 agentFactory 注入）
 *   ai-no-api         src/ai 是下层，不许反向依赖 src/api
 *
 * 用法：node scripts/lint.js [--quiet]
 * 出口码：0 = 通过，1 = 有违规
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
// spawnSync 随 gitScope() 一起搬进了 scripts/eslint-ignores.js（本文件不再自己跑 git）

const ROOT = path.join(__dirname, '..');

/**
 * 去掉注释（可选再去掉字符串字面量）。
 *
 * 两种形态各有用处：
 *  - 去掉字符串：给"代码骨架"类规则用（api.js 的注释里就出现过 writeFileSync 这个词，
 *    字符串里也可能出现 Promise.all 这种文本，不该误报）。
 *  - 保留字符串：给 require 类规则用——**模块名本身就住在字符串里**，
 *    去掉字符串等于把规则废掉（这个坑在写测试时被 4 个失败用例抓出来）。
 *
 * 模板字符串整体按字符串处理：`${}` 里的代码也会被去掉，这是已知的保守取舍。
 */
function stripSource(src, { keepStrings = false } = {}) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && c2 === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i++; } i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      out += keepStrings ? src.slice(start, i) : (quote === '`' ? '``' : '""');
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 去掉注释与字符串（"代码骨架"规则用） */
const stripCommentsAndStrings = (src) => stripSource(src);

/** 逐行扫描：返回 [{line, text}]，已剔除注释与字符串 */
function codeLines(stripped) {
  return stripped.split('\n').map((text, i) => ({ line: i + 1, text }));
}

/** 该行是否被显式豁免（必须写明理由，避免随手关规则） */
const isAllowed = (rawLine) => /lint-allow\b.*[：:—-]\s*\S/.test(rawLine) || /lint-allow-next-line\b.*[：:—-]\s*\S/.test(rawLine);

/** 仓库相对路径（统一 `/` 分隔），作用域与依赖判定都走它 */
const toRel = (f) => String(f || '').split(path.sep).join('/');

/**
 * 把 `require('./x')` 解析成**仓库相对路径**，供"依赖方向"类规则按领域前缀判定。
 *
 * 为什么必须解析而不是看字面量（BE-D03）：旧规则拿 `require` 的**原始字符串**去正则匹配
 * （`/ai[\\/]/`、`/\.\.\/api/`），文件一搬家，相对深度就变了（`../ai/x` → `../../ai/x`），
 * 而字面量正则认不出新形态，规则就**静默失效**——正是"搬文件逃过检查"。
 * 解析成仓库相对路径后，判定只与"目标属于哪个领域"有关，与搬家后的相对深度无关。
 *
 * @param {string} fromFile 当前文件（仓库相对路径，`/` 或 `\` 均可）
 * @param {string} spec require 的模块名
 * @returns {string|null} 仓库相对路径；裸模块名（内建/第三方）或越出仓库时为 null
 */
function resolveRequireTarget(fromFile, spec) {
  const s = String(spec || '');
  if (!s.startsWith('.')) return null;
  // 逐段解析而不是 `path.posix.normalize`：normalize 会在**越过仓库根**时静默夹到根
  // （`src/engine/phases/night/../../../../ai/llm` 会变成 `ai/llm`，看起来像一个合法的仓库内路径），
  // 那会让"逃出仓库的引用"被当成真实路径参与领域判定。这里一旦 `..` 弹空就直接判为不可解析。
  const stack = path.posix.dirname(toRel(fromFile)).split('/').filter((p) => p && p !== '.');
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) return null; // 越出仓库根：不参与领域判定
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.length ? stack.join('/') : null;
}

/**
 * 生产 LLM **物理出口**白名单：只有这里列出的文件可以发 `fetch`。
 *
 * 为什么是"声明式清单"而不是"看文件名后缀"（BE-D03）：旧规则写死
 * `norm.endsWith('src/ai/llm.js')`，而真正发 HTTP 的其实不是 llm.js —— 搬家或改名后
 * `isLlm` 永远为假，守卫要么误报、要么靠行内豁免兜着，等于**绑在旧精确路径上**。
 * 现在改成显式清单，并由 `test/guard-coverage-contract.test.js` 核对三件事：
 *   ① 清单里的文件都存在（改名/搬家后守卫必须**响亮地**失败，而不是静默失效）；
 *   ② 清单**恰好等于** `src/ai/**` 里真正出现 `fetch(` 的文件集合（多一个少一个都判红）；
 *   ③ 清单规模 ≤3 且都在 `src/ai/**` 下（不允许把整个 src/ai 设成网络白名单）。
 */
const LLM_TRANSPORT = new Map([
  ['src/ai/gateway/llm/llm-attempt.js', '物理 HTTP 出口：llm.js 的唯一底层尝试通道，入队与预算由 scheduler／requestScope 决定'],
  ['src/ai/gateway/transport/probe.js', '额度探测出口：按设计绕过调度器（探测并发本身即被测对象），只能由本机管理权限触发'],
]);

/** 允许在 `src/ai` 内自行并发扇出的模块（按职责声明，同样由契约用例核对） */
const AI_CONCURRENCY_OWNERS = new Map([
  ['src/ai/gateway/transport/probe.js', '额度探测：并发即被测对象，需等待同档请求全部收尾以免遗留在途请求'],
]);

/**
 * API 域内**允许**同步写的文件白名单（默认空：定时落盘路径必须用 fs.promises + 原子替换）。
 * 真值只在声明里，不在正则里；新增例外必须在此写明理由，并由契约用例核对文件存在。
 */
const API_SYNC_WRITE_ALLOWED = new Map([]);

/** API 领域：门面 `src/api.js` ＋ 实现模块 `src/api/**`（含裸 `src/api`，按前缀，搬家后自动跟随） */
const isApiDomain = (f) => /^src\/api(\.js|\/|$)/.test(toRel(f));

const RULES = [
  {
    id: 'no-test-suffix-outside-test',
    desc: '测试目录之外的文件名不得以 -test.js / .test.js 结尾：node --test 的自动发现规则包含 **/*-test.js，'
      + '这类文件会被当测试文件执行。事故记录：scripts/serve-test.js（测试实例启动器）被 coverage 门禁'
      + '（node --test --experimental-test-coverage，无路径参数）当测试跑，它 spawn 的常驻 server.js 永不退出，'
      + '导致 `npm run gate` 无限挂起（实测 40+ 分钟无进展）',
    scope: () => true,
    check(stripped, raw, file) {
      if (/^test[\\/]/.test(file)) return []; // test/ 目录下的 *-test.js 是正常测试文件
      const base = path.basename(file);
      if (/-test\.js$/.test(base) || /\.test\.js$/.test(base)) {
        return [{ line: 1, msg: `文件名「${base}」会命中 node --test 的自动发现规则（**/*-test.js），请改名（例如 -check.js / -harness.js）` }];
      }
      return [];
    },
  },
  {
    id: 'no-runtime-deps',
    keepStrings: true, // 模块名在字符串里，剥掉字符串等于废掉这条规则
    desc: '运行时零依赖：只能 require 相对路径或 Node 内建模块',
    scope: (f) => /^src[\\/]/.test(f) || f === 'server.js',
    check(stripped, raw, file) {
      const out = [];
      const lines = codeLines(stripped);
      for (const { line, text } of lines) {
        for (const m of text.matchAll(/require\(\s*([^)]+)\)/g)) {
          const arg = m[1].trim();
          const lit = /^['"]([^'"]+)['"]$/.exec(arg);
          if (!lit) continue; // 动态 require（如 require('./' + name)）另行判断
          const mod = lit[1];
          if (mod.startsWith('.') || mod.startsWith('node:') || Module.builtinModules.includes(mod)) continue;
          if (isAllowed(raw.split('\n')[line - 1] || '')) continue;
          out.push({ line, msg: `引入了第三方模块「${mod}」——本项目运行时必须零依赖` });
        }
      }
      return out;
    },
  },
  {
    id: 'engine-rng',
    desc: 'src/engine 内禁止调用 Math.random()（会破坏断点重放的确定性）',
    scope: (f) => /^src[\\/]engine[\\/]/.test(f),
    check(stripped, raw) {
      const out = [];
      for (const { line, text } of codeLines(stripped)) {
        // `rnd = Math.random`（无括号，默认参数）是允许的；`Math.random()` 是真调用
        if (!/Math\.random\s*\(/.test(text)) continue;
        if (isAllowed(raw.split('\n')[line - 1] || '')) continue;
        out.push({ line, msg: '调用了 Math.random()：引擎随机性必须走 game.rnd（否则锚点重放会错位，决策 journal 永不命中）。默认参数写法 `= Math.random` 是允许的' });
      }
      return out;
    },
  },
  {
    id: 'llm-must-go-through-scheduler',
    desc: 'LLM 调用必须经调度器：HTTP 只能在声明的物理出口（LLM_TRANSPORT）里发，其余一律禁止',
    // 旧规则是"src/ai 内禁止并发原语"，后来改成"HTTP 只能在 src/ai/llm.js 里发"——后者又绑死在
    // **旧精确路径**上：真正发 HTTP 的是 llm-attempt.js 与 probe.js，而 llm.js 自己并不发。
    // 现在把边界写成**声明式清单**（LLM_TRANSPORT / AI_CONCURRENCY_OWNERS），由契约用例核对
    // "清单 == 真正出现 fetch( 的文件集合"，改名或搬家都会让守卫响亮地失败，而不是静默失效。
    //   · 出口清单之外不得出现 `fetch(`（绕过出口就等于绕过 scheduler 的入队与预算）；
    //   · src/ai 业务层不得自己开并发扇出，除 AI_CONCURRENCY_OWNERS 声明的模块；
    //   · **src/engine 允许 Promise.all**：那里的扇出最终都会落到 scheduler 排队，
    //     这正是多 Key 并行需要的写法（投票/夜晚步骤并行），不要把它当成违规改回去。
    scope: (f) => /^src[\\/](ai|engine)[\\/]/.test(f),
    check(stripped, raw, file) {
      const out = [];
      const norm = toRel(file);
      const isTransport = LLM_TRANSPORT.has(norm);
      const isConcurrencyOwner = AI_CONCURRENCY_OWNERS.has(norm);
      const inAi = /^src\/ai\//.test(norm);
      for (const { line, text } of codeLines(stripped)) {
        if (isAllowed(raw.split('\n')[line - 1] || '')) continue;
        if (!isTransport && /\bfetch\s*\(/.test(text) && !/global\.fetch/.test(text)) {
          out.push({ line, msg: `直接调用 fetch：生产 LLM 出口只允许声明的物理出口（${[...LLM_TRANSPORT.keys()].join('、')}）。绕过它就等于绕过 scheduler 的入队与预算；确需新增出口请在 LLM_TRANSPORT 里写明理由` });
        }
        if (inAi && !isConcurrencyOwner) {
          const m = /Promise\.(all|allSettled|race|any)\s*\(/.exec(text);
          if (m) {
            out.push({ line, msg: `src/ai 业务层使用了 Promise.${m[1]}：并发扇出只能由 scheduler 或声明的并发责任模块（${[...AI_CONCURRENCY_OWNERS.keys()].join('、') || '无'}）决定` });
          }
        }
      }
      return out;
    },
  },
  {
    id: 'api-no-sync-write',
    desc: 'API 域（门面 src/api.js 与实现模块 src/api/**）内禁止同步写（4 秒一次的定时落盘不能阻塞事件循环）',
    // BE-D03：旧作用域只写死 `src/api.js` 一个文件，而上一轮拆分后 API 实现已经散在
    // src/api/common/** 与 src/api/routes/**（35 个文件）——在那些文件里写 writeFileSync 完全
    // 不被拦。现在按**领域前缀**取作用域，搬家后自动跟随；例外只能进 API_SYNC_WRITE_ALLOWED
    // 并写明理由（默认空：定时落盘路径必须用 fs.promises + 原子替换）。
    scope: (f) => isApiDomain(f),
    check(stripped, raw, file) {
      if (API_SYNC_WRITE_ALLOWED.has(toRel(file))) return [];
      const out = [];
      for (const { line, text } of codeLines(stripped)) {
        if (!/\b(writeFileSync|appendFileSync)\s*\(/.test(text)) continue;
        if (isAllowed(raw.split('\n')[line - 1] || '')) continue;
        out.push({ line, msg: '同步写文件：定时落盘路径必须用 fs.promises + 原子替换，否则阻塞事件循环（确需例外请登记 API_SYNC_WRITE_ALLOWED 并写明理由）' });
      }
      return out;
    },
  },
  {
    id: 'no-console',
    desc: 'src 与 server.js 内禁止直接 console（必须走 logger，否则前端/日志看不到）',
    scope: (f) => /^src[\\/]/.test(f) || f === 'server.js',
    check(stripped, raw) {
      const out = [];
      const rawLines = raw.split('\n');
      for (const { line, text } of codeLines(stripped)) {
        if (!/\bconsole\s*\.\s*(log|info|warn|error|debug)\s*\(/.test(text)) continue;
        // 允许：上一行或本行有带理由的 lint-allow
        if (isAllowed(rawLines[line - 1] || '') || isAllowed(rawLines[line - 2] || '')) continue;
        out.push({ line, msg: '直接使用 console：请改用注入的 logger（需要保留时用 `// lint-allow: no-console — 理由` 显式豁免）' });
      }
      return out;
    },
  },
  {
    id: 'engine-no-ai',
    keepStrings: true,
    desc: 'src/engine 是纯逻辑层，不得依赖 AI 层（AI 必须靠 agentFactory 注入）',
    scope: (f) => /^src[\\/]engine[\\/]/.test(f),
    check(stripped, raw, file) {
      const out = [];
      for (const { line, text } of codeLines(stripped)) {
        for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          // BE-D03：按**解析后的仓库相对路径**判定依赖方向，而不是拿字面量正则去猜
          // （`../ai/x` 搬成 `../../ai/x` 后，旧的字面量正则就认不出来了）
          const target = resolveRequireTarget(file, m[1]);
          if (target && /^src\/ai\//.test(target)) {
            out.push({ line, msg: `引擎层依赖了 AI 层（${m[1]} → ${target}）：请改用注入（agentFactory），否则引擎不再可独立测试` });
          }
        }
      }
      return out;
    },
  },
  {
    id: 'ai-no-api',
    keepStrings: true,
    desc: 'src/ai 是下层，不得反向依赖 src/api',
    scope: (f) => /^src[\\/]ai[\\/]/.test(f),
    check(stripped, raw, file) {
      const out = [];
      for (const { line, text } of codeLines(stripped)) {
        for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          const target = resolveRequireTarget(file, m[1]);
          if (target && /^src\/api(\.js|\/|$)/.test(target)) {
            out.push({ line, msg: `AI 层反向依赖了 API 层（${m[1]} → ${target}）` });
          }
        }
      }
      return out;
    },
  },
];

/** 对一段源码做全部适用规则的检查（导出以便测试） */
function lintSource(code, file) {
  const out = [];
  try {
    new vm.Script(code, { filename: file }); // 语法
  } catch (e) {
    out.push({ rule: 'syntax', line: e.lineNumber || 0, msg: `语法错误：${e.message}` });
    return out; // 解析失败就不再跑其它规则（行号会乱）
  }
  const stripped = stripCommentsAndStrings(code);
  const noComments = stripSource(code, { keepStrings: true }); // require 类规则必须保留模块名字符串
  for (const r of RULES) {
    if (r.scope && !r.scope(file)) continue;
    const src = r.keepStrings ? noComments : stripped;
    for (const v of r.check(src, code, file)) out.push({ rule: r.id, line: v.line, msg: v.msg });
  }
  return out;
}

/**
 * 路径键：作用域里**所有**集合（ignored / protected）与比较都走它，统一忽略大小写。
 *
 * 为什么不能按字节比较（本次实测的真实缺陷，完整推导见下方 ② 的说明）：
 *   git 只在**它自己的索引查找失败**时才把目录折叠成 `dir/`；而索引查找失败最典型的成因就是
 *   「索引里的路径与磁盘上的目录名大小写不一致」（POSIX 上直接 `mv Ghost ghost`、Windows 上
 *   `core.ignorecase=false` 时同样如此）。于是"磁盘名"与"索引名"两边一大小写不一致，
 *   `protected.has(rel)` 就永远为假 —— "绝不剪枝"恰好在唯一被触发的
 *   情形下失效，被跟踪的源码被静默排掉。忽略大小写后，两个集合的这一类差异不再能骗过它。
 *   方向仍然是"宁可多扫"：小写相同只可能是同一条路径，多保留一个目录最多多看几个文件。
 *
 * 实现与 eslint 侧**共用一份**：`scripts/eslint-ignores.js` 的 `pathKey`
 * （同一处判定不能被两条门禁各写一遍 —— 见那边的文件头）。
 */
const { pathKey, gitScopeFacts } = require('./eslint-ignores');

/**
 * 扫描范围里「不该看的生成物」集合 —— 真值取自 `.gitignore`，不再靠 skip 里的目录名硬编码。
 *
 * 为什么必须改（本次修复的直接动因）：生成物清单的真值在 `.gitignore` 里，硬编码的目录名
 * 「漏一个就漏一类」，而漏掉的那一类会让读数随「本机跑没跑过打包/验收脚本」漂移。
 * 实测：`output/playwright/verify-ux-v2.js` 被 `.gitignore:15` 忽略，却是浏览器验收脚本的产物 ——
 * 它被当源码数了进去，于是主工作树 `npm run lint` 报 **197** 个 JS 文件，干净 worktree 只有 **196** 个。
 * 而静态 skip 集**压根不认**这 6 个被忽略的生成目录：`.playwright-cli/`、`desktop/dist/`、
 * `desktop/node_modules/`、`migrations/`、`output/playwright/`、`profiles/` —— 每一个都可能复制同样的漂移。
 *
 * 为什么**不会**误排源码（本函数的核心不变式，两层保证）：
 *   ① `git ls-files --others` 只列**未跟踪**项 ⇒ 被跟踪的文件永远不在 ignored 里。
 *      反例正是 `output/`：它整体**没有**被忽略，下面还躺着被跟踪的
 *      `output/review-2026-09-20/reproduce.cjs` —— 所以「把 'output' 加进 skip」是错的修法。
 *   ② 万一某天出现「整个目录被忽略、但目录里仍有被跟踪文件」（`profiles/`、`migrations/` 这类
 *      运行时数据目录最可能变成这样），`--directory` 会把该目录整条列出来，按目录剪枝就会连
 *      **被跟踪的源码一起排掉**。所以这里同时取 `git ls-files -z` 的被跟踪清单，
 *      凡是「有被跟踪文件住在里面」的目录一律**不剪枝**（宁可多扫，绝不漏扫源码）。
 *      实测当前仓库 25 个被忽略条目中有 0 个含被跟踪文件，但这条不能靠"现在恰好没有"。
 *
 * ══ 本次（缺口 B）实测：② 这条分支**不是**死代码，而且它原先在唯一能触发的情形下是**失效**的 ══
 * 先弄清 git 什么时候才会把目录折叠成一条（真实 `git init` 的临时仓库实测，git 2.53）：
 *   · 目录里**有任何索引条目**（含"已从工作区删除但索引里还在"的文件）→ git 一律**递归**进去，
 *     逐条列出里面的未跟踪项（`ghost/junk.log`、`ghost/sub/`…），从不给出 `ghost/`；
 *     索引里的路径与磁盘目录名**大小写不一致**、且 `core.ignorecase=false`（POSIX 默认行为，
 *     Windows 上也能显式配出来）→ git 自己的路径查找失败 → **折叠成 `ghost/`**。
 * 也就是说：② 的前提「ignored 里出现了目录条目」只在**最后那一种**情形下成立，而那种情形下
 * 忽略项取的是**磁盘名**（`ghost`）、被跟踪清单取的是**索引名**（`Ghost/keep.js`），
 * 两个集合按字节比较永远不相等 —— 承诺"绝不剪枝"的判定恰好为假，
 * 于是**被跟踪的源码真的被排掉了**（`test/lint-gitscope.test.js` 用真实 git 仓库把这个红→绿钉住）。
 * 修法：所有集合都用 `pathKey()`（忽略大小写）后的键比较。方向上仍然只会**多扫**：
 * 小写相同只可能是同一条路径的大小写差异，而"多保留一个目录"最多让门禁多看几个文件。
 *
 * 顺带修掉的第二个真缺陷：取被忽略项时**必须带 `-z`**。`core.quotePath` 默认 true，
 * 含非 ASCII 的路径会被 C-quote 成 `"\347\224\237\346\210\220\347\211\251/"` 这种字面量，
 * 它永远不等于磁盘上的真实相对路径 —— 被忽略的非 ASCII 目录因此**永远剪不掉**（只会多扫）。
 * 实测（git 2.53 / Windows）：`生成物/` 在 `-z` 下是 `生成物/`，不带 `-z` 是 `"\347\224\237…/"`。
 * 本仓库当前 25 个被忽略条目全为 ASCII，故两处修法在当下都是**行为中立**的
 * （修复前后 `listFiles()` 的数量一致，本次实测同为 208 个 JS 文件；此后其他批次新增文件
 * 会让这个数字自然变大，与本修法无关）。
 *
 * ══ A3c：这份作用域不再由本文件自己算（同一逻辑不许有两份实现）═════════════════
 * 上面那两条 git 命令、`-z` 解析、路径归一化、"哪些忽略项里住着被跟踪文件"的判定，原先本文件与
 * `scripts/eslint-ignores.js` **各写了一遍**（本文件用 `trackedDirs` 祖先集合，那边用前缀匹配）。
 * 两份在方向上一致，但没有任何东西保证它们一致 —— `npm run lint` 与 `npx --no-install eslint .`
 * 会悄悄跑在不同的作用域上。现在全部委托给 `gitScopeFacts()`（见 scripts/eslint-ignores.js 文件头）。
 *
 * 返回的 `protected` 与原先的 `trackedDirs` **在 listFiles 的用法下逐字等价**，理由是：
 *   listFiles 只在 `ignored.has(key)` 为真时才问 `protected.has(key)`，即只会用**忽略条目的键**去问。
 *   · 目录条目 `d/`：`trackedDirs.has('d')` ⟺ 存在被跟踪文件 t 满足 `t.startsWith('d/')`
 *     ⟺ 前缀判定命中 ⟺ `protected.has('d')`；
 *   · 文件条目 `f`：它不可能是任何被跟踪路径的祖先目录（同一路径不可能既是文件又是目录），
 *     所以原式里的 `e.isDirectory()` 已经把它挡在门外 —— 两个集合对它的取值都无关紧要。
 *   集合里多出来的键（受保护、但不是忽略条目）从不被问到，故不影响结果。
 *   等价性另由 `test/eslint-scope.test.js` 的"单一真值"用例逐条钉住。
 *
 * git 不可用时（脱离仓库的拷贝等）返回 null，退回 skip 的静态兜底：宁可漏排生成物，也不误排源码。
 *
 * @returns {{ignored: Set<string>, protected: Set<string>}|null} 两个集合的键都过了 pathKey()
 */
function gitScope() {
  // 退化路径与修改前逐字一致：只要求"被忽略清单"可取到；被跟踪清单取不到时 protected 为空集，
  // 于是只按"被忽略"剪枝（修改前 trackedDirs 同样为空）
  const facts = gitScopeFacts(ROOT);
  if (!facts.ignored) return null;
  return { ignored: facts.ignoredKeys, protected: facts.protectedKeys };
}

function listFiles() {
  const out = [];
  // release/ 是打包产物（内含源码副本，天生是快照）：扫它没意义，改动源码后还会产生假报错
  const skip = new Set(['node_modules', '.git', 'saves', 'logs', 'app', 'android', 'dist', 'release']);
  // 生成物/构建目录一律以 .gitignore 为准（见 gitScope 注释）；skip 只当 git 不可用时的兜底
  const scope = gitScope();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (scope) {
        // 集合里的键都过了 pathKey()（忽略大小写）：见 gitScope ② 的实测缺陷
        const key = pathKey(path.relative(ROOT, p).split(path.sep).join('/'));
        // 被忽略的目录里若住着被跟踪的文件，绝不剪枝（判定来自共享模块，见 gitScope 的等价性说明）
        if (scope.ignored.has(key) && !(e.isDirectory() && scope.protected.has(key))) continue;
      }
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(path.relative(ROOT, p));
    }
  };
  walk(ROOT);
  return out.sort();
}

function lintAll() {
  const results = [];
  for (const file of listFiles()) {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const v of lintSource(code, file)) results.push({ file, ...v });
  }
  return results;
}

if (require.main === module) {
  const quiet = process.argv.includes('--quiet');
  const files = listFiles();
  // `--scope`：只报"每条规则实际覆盖多少文件"，用来核查守卫有没有盯住真正的实现模块（BE-D03）。
  // 不跑违规检查、不影响退出码语义（0 = 命令本身成功）。
  if (process.argv.includes('--scope')) {
    const rows = RULES.map((r) => ({ id: r.id, files: files.filter((f) => !r.scope || r.scope(f)).length }));
    if (process.argv.includes('--json')) console.log(JSON.stringify({ total: files.length, rules: rows }, null, 2));
    else {
      console.log(`守卫作用域覆盖（共 ${files.length} 个 JS 文件）：`);
      for (const r of rows) console.log(`  ${String(r.files).padStart(4)}  ${r.id}`);
    }
    process.exit(0);
  }
  const results = lintAll();
  if (!quiet) console.log(`检查 ${files.length} 个 JS 文件，${RULES.length + 1} 条规则`);
  if (results.length) {
    console.error(`\n✖ 发现 ${results.length} 处违规：\n`);
    for (const r of results) console.error(`  ${r.file}:${r.line}  [${r.rule}] ${r.msg}`);
    console.error('\n规则说明见 scripts/lint.js 顶部注释。');
    process.exit(1);
  }
  console.log(`✓ 全部通过（${files.length} 文件）`);
}

module.exports = {
  lintSource, lintAll, listFiles, stripCommentsAndStrings, stripSource, RULES,
  resolveRequireTarget, toRel, isApiDomain, LLM_TRANSPORT, AI_CONCURRENCY_OWNERS, API_SYNC_WRITE_ALLOWED,
};
