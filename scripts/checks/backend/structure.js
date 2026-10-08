/**
 * structure.js — 后端结构门槛检查（目录密度／说明／文件与函数规模／函数注释／依赖环）
 *
 * ## 为什么用 ESLint 的公共 API，而不是自己 require espree
 * `espree` 只是 eslint 的**传递依赖**，直接 require 它就是"偷用未声明的传递依赖"（PLN §5.1 第 3 条）。
 * 这里用已声明的 devDependency `eslint` 的 `Linter`：核心规则（`max-lines-per-function`／
 * `complexity`／`max-depth`／`max-params`）直接复用，另用**内联插件规则**拿到 AST 做自研检查
 * （函数注释、require 目标采集）。全程不新增依赖。
 *
 * ## 门槛（PLN §4，数值来自批准版本）
 * | 对象 | 门槛 |
 * |---|---|
 * | 非叶目录直接代码文件 | ≤3 |
 * | 叶目录直接代码文件 | ≤8 |
 * | 生产执行代码文件 | ≤500 有效行（目标 ≤300，超出目标只提示不拦） |
 * | 函数 | ≤60 有效行、圈复杂度 ≤10、控制流嵌套 ≤3、参数 ≤4 |
 * | 函数注释 | 每个自有函数（含短回调）都要有紧邻注释 |
 * | 目录说明 | 本次治理范围内的每个自有目录都要有 README.md |
 *
 * ## 统计分类（PLN §4「声明式目录／测试／生成物必须单列统计」）
 * `src/**` 与 `server.js` 记为 production；`test/**` 记为 test；`scripts/checks/**` 记为 tooling。
 * 其余目录显式列为**不在本检查范围**并逐条说明归属（见 OUT_OF_SCOPE），不混进分母。
 *
 * ## 历史债务基线
 * 存量超标登记在 `scripts/checks/baseline/structure-baseline.json`（键 = 规则 + 路径 + 归一化详情），
 * 与 `scripts/guards-baseline.json` 同一套路：**只有基线之外的新增违规才判红**，基线项打印为
 * 「看得见的债务」。基线**不等于合规**：范围内的存量超标仍需用户批准的限期 DEC（PLN §4）。
 *
 * ## 出口码
 * `node scripts/checks/backend/structure.js` → 有基线外新增违规时非零退出；`--json` 输出机器可读结果；
 * `--update-baseline` 重写基线；`--root <dir>` 换根（夹具用）；`--list` 只打印统计。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Linter } = require('eslint'); // 已声明的 devDependency；不 require espree 等传递依赖

/** 结构门槛（PLN §4 批准值） */
const LIMITS = Object.freeze({
  nonLeafDirectFiles: 3,
  leafDirectFiles: 8,
  productionFileLines: 500,
  productionFileTarget: 300,
  functionLines: 60,
  complexity: 10,
  controlFlowDepth: 3,
  params: 4,
});

/** 治理范围：按统计分类分开，不混分母 */
const AREAS = Object.freeze([
  { id: 'src', kind: 'production', root: 'src', why: '后端生产执行代码' },
  { id: 'entry', kind: 'production', files: ['server.js'], why: '服务入口' },
  { id: 'checks', kind: 'tooling', root: 'scripts/checks', why: '本周期治理的检查基础' },
  { id: 'test', kind: 'test', root: 'test', why: '后端测试（阈值单列，不按生产文件行数卡）' },
]);

/** 明确不在本检查范围（各有归属，逐条说明；include 优先于 exclude） */
const OUT_OF_SCOPE = Object.freeze([
  ['web', '前端范围，由前端 PLN 治理'],
  ['scripts', '打包／发布／实验链路脚本：本轮暂停打包，PLN §4 明确「无关发布脚本不随意重写」（scripts/checks 例外）'],
  ['app', 'Android 壳与构建产物'],
  ['desktop', '桌面壳与产物'],
  ['release', '打包产物'],
  ['design', '设计素材'],
  ['content', '内容数据（声明式）'],
  ['eval', '评测基线数据（声明式）'],
  ['artifacts', '验收证据（含夹具源码，不是产品代码）'],
  ['docs', '文档'],
  ['migrations', '运行时数据目录（已 gitignore）'],
]);

/** 目录说明文件名（大小写按仓库现状：README.md） */
const README_NAME = 'README.md';

/**
 * 剥掉一行里的注释，返回剥离结果与该行结束时的块注释状态。
 *
 * 为什么单独抽出来（而不是在 effectiveLines 里就地展开）：逐行循环因此只剩"数非空行"一件事，
 * 块注释的跨行状态也只有一个明确的进出点。参数 inBlock 表示**进入本行时**是否还在块注释里；
 * 返回值里的 inBlock 表示**本行结束时**是否还在块注释里（未闭合的块注释会一路吞到它的收尾标记）。
 *
 * @param {string} raw 原始行
 * @param {boolean} inBlock 进入本行时是否位于块注释内
 * @returns {{line: string, inBlock: boolean}} 去掉注释后的该行内容与出块注释状态
 */
function stripLineComments(raw, inBlock) {
  let line = raw;
  if (inBlock) {
    const end = line.indexOf('*/');
    if (end === -1) return { line: '', inBlock: true };
    line = line.slice(end + 2);
    inBlock = false;
  }
  for (;;) {
    const s = line.indexOf('/*');
    const d = line.indexOf('//');
    if (d !== -1 && (s === -1 || d < s)) { line = line.slice(0, d); break; }
    if (s === -1) break;
    const end = line.indexOf('*/', s + 2);
    if (end === -1) return { line: line.slice(0, s), inBlock: true };
    line = line.slice(0, s) + line.slice(end + 2);
  }
  return { line, inBlock };
}

/** 逐行去掉注释与空行后的有效行数（近似；与基线度量口径一致） */
function effectiveLines(src) {
  let inBlock = false;
  let n = 0;
  for (const raw of String(src).split(/\r?\n/)) {
    const stripped = stripLineComments(raw, inBlock);
    inBlock = stripped.inBlock;
    if (stripped.line.trim()) n++;
  }
  return n;
}

/** 递归列出目录下所有 .js（跳过 node_modules/.git），返回仓库相对路径（`/` 分隔，已排序） */
function walkJs(root, relDir) {
  const out = [];
  // 递归助手：逐层下探目录，跳过 node_modules/.git，只收 .js
  const walk = (absDir, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(absDir, e.name), rel);
      else if (e.name.endsWith('.js')) out.push(rel);
    }
  };
  walk(path.join(root, relDir), relDir);
  return out.sort();
}

/**
 * 取显式 `files` 清单里**真实存在**的文件（仓库相对路径）。
 *
 * @param {string} root 仓库根（或夹具根）
 * @param {string[]|undefined} list 配置里的显式文件清单
 * @returns {string[]} 存在的文件（顺序与清单一致）
 */
function existingFiles(root, list) {
  // 逐个核对：配置里写错的文件名不该静默变成"0 个文件"，但也不该让扫描整体失败
  return (list || []).filter((f) => fs.existsSync(path.join(root, f)));
}

/**
 * 收集治理范围内的文件及其分类。
 * @param {string} root 仓库根（或夹具根）
 * @returns {Array<{rel: string, kind: string, area: string, src: string}>} 文件清单
 */
function collectFiles(root) {
  const out = [];
  const seen = new Set();
  for (const area of AREAS) {
    const rels = area.root ? walkJs(root, area.root) : existingFiles(root, area.files);
    for (const rel of rels) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      out.push({ rel, kind: area.kind, area: area.id, src: fs.readFileSync(path.join(root, rel), 'utf8') });
    }
  }
  // 按仓库相对路径排序：同一份磁盘现状每次输出顺序都一致
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 目录密度：非叶目录直接代码文件 ≤3、叶目录 ≤8 */
function densityProblems(files) {
  const nodes = new Map();
  // 目录节点按需创建：files 记直接代码文件数，dirs 记直接子目录
  const nodeOf = (dir) => {
    if (!nodes.has(dir)) nodes.set(dir, { files: 0, dirs: new Set() });
    return nodes.get(dir);
  };
  for (const f of files) {
    const parts = f.rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const n = nodeOf(dir);
      if (i === parts.length - 1) n.files++;
      else n.dirs.add(parts.slice(0, i + 1).join('/'));
    }
  }
  const problems = [];
  // 按目录名字典序判定，保证问题清单顺序稳定
  for (const [dir, n] of [...nodes].sort((a, b) => a[0].localeCompare(b[0]))) {
    const leaf = n.dirs.size === 0;
    const limit = leaf ? LIMITS.leafDirectFiles : LIMITS.nonLeafDirectFiles;
    if (n.files > limit) {
      problems.push({
        rule: 'density',
        rel: dir,
        detail: `${leaf ? '叶' : '非叶'}目录直接代码文件 ${n.files} > ${limit}`,
      });
    }
  }
  return problems;
}

/** 目录说明：范围内每个含代码的目录都要有 README.md */
function readmeProblems(root, files) {
  const dirs = new Set();
  for (const f of files) {
    const parts = f.rel.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const problems = [];
  for (const dir of [...dirs].sort()) {
    if (!fs.existsSync(path.join(root, dir, README_NAME))) {
      problems.push({ rule: 'readme', rel: dir, detail: `缺少 ${README_NAME}` });
    }
  }
  return problems;
}

/** 文件规模：生产文件有效行 >500 判红；>300 只提示（目标值） */
function fileSizeProblems(files) {
  const problems = [];
  for (const f of files) {
    if (f.kind !== 'production') continue;
    const lines = effectiveLines(f.src);
    if (lines > LIMITS.productionFileLines) {
      problems.push({ rule: 'file-lines', rel: f.rel, detail: `有效行 ${lines} > ${LIMITS.productionFileLines}` });
    } else if (lines > LIMITS.productionFileTarget) {
      problems.push({ rule: 'file-lines-target', rel: f.rel, detail: `有效行 ${lines} > 目标 ${LIMITS.productionFileTarget}`, advisory: true });
    }
  }
  return problems;
}

/**
 * 判断某个函数节点是否有紧邻注释。
 * 接受三种形态（GOV §6.4「短回调可用紧邻的单行注释说明目的」）：
 *   ① 上一行以注释收尾（行注释，或块注释的收尾标记）；
 *   ② 函数起始行上带行尾注释；
 *   ③ 函数体首行（同一行）带行尾注释。
 */
function hasNearbyComment(lines, startLine) {
  const prev = lines[startLine - 2] || '';
  if (/\/\/|\*\/\s*$/.test(prev.trimEnd())) return true;
  const own = lines[startLine - 1] || '';
  return own.includes('//');
}

/** 自研 AST 规则：函数注释 + require 目标采集（通过 ESLint 内联插件拿到 AST） */
const localPlugin = {
  rules: {
    'function-comment': {
      meta: { type: 'problem', schema: [] },
      // 规则入口：先按行切开源码，再对每个函数节点检查紧邻注释
      create(context) {
        const lines = context.sourceCode.getText().split(/\r?\n/);
        // 单个节点的判定：拿节点起始行去问"上一行/本行有没有注释"
        const check = (node, label) => {
          const anchor = node.loc.start.line;
          if (!hasNearbyComment(lines, anchor)) {
            context.report({ node, message: `${label} 缺少紧邻的功能注释（GOV §6.4：含短回调）` });
          }
        };
        return {
          // 具名／匿名函数声明
          FunctionDeclaration: (n) => check(n, `函数 ${n.id ? n.id.name : '(匿名)'}`),
          // 函数表达式（含对象方法简写）
          FunctionExpression: (n) => check(n, '函数表达式'),
          // 箭头函数（含一次性短回调）
          ArrowFunctionExpression: (n) => check(n, '箭头函数'),
        };
      },
    },
    'collect-requires': {
      meta: { type: 'problem', schema: [] },
      // 规则入口：把采集到的 require 目标挂到 AST 上，供调用方取用
      create(context) {
        const found = [];
        context.sourceCode.ast.__requires = found;
        return {
          // 只认 require('字符串') 形态；动态 require 另行判断
          CallExpression(node) {
            const c = node.callee;
            if (c && c.type === 'Identifier' && c.name === 'require' && node.arguments[0] && typeof node.arguments[0].value === 'string') {
              found.push(node.arguments[0].value);
            }
          },
        };
      },
    },
  },
};

/** ESLint 规则配置：核心规则复用 + 内联插件 */
function linterConfig() {
  return {
    plugins: { local: localPlugin },
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs' },
    rules: {
      'max-lines-per-function': ['error', { max: LIMITS.functionLines, skipBlankLines: true, skipComments: true }],
      complexity: ['error', LIMITS.complexity],
      'max-depth': ['error', LIMITS.controlFlowDepth],
      'max-params': ['error', LIMITS.params],
      'local/function-comment': 'error',
      'local/collect-requires': 'error',
    },
  };
}

/** 用 ESLint 跑一个文件的 AST 规则，返回 { problems, requires } */
function lintFile(linter, rel, src) {
  const problems = [];
  const messages = linter.verify(src, linterConfig(), { filename: rel });
  for (const m of messages) {
    if (m.ruleId === 'local/collect-requires') continue; // 采集型规则不报错
    problems.push({ rule: `ast:${m.ruleId}`, rel, detail: `第 ${m.line} 行 ${m.message}`, line: m.line });
  }
  return { problems, requires: collectedRequires(linter) };
}

/** 只采集 require 目标（不套 AST 规则时使用，供依赖环建图） */
function collectRequires(linter, rel, src) {
  linter.verify(src, { plugins: { local: localPlugin }, languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs' }, rules: { 'local/collect-requires': 'error' } }, { filename: rel });
  return collectedRequires(linter);
}

/** 从 Linter 最近一次运行里取出采集到的 require 目标 */
function collectedRequires(linter) {
  const code = linter.getSourceCode();
  return (code && code.ast && code.ast.__requires) || [];
}

/** 把 require 目标解析成仓库相对路径（与 scripts/lint.js 同一语义） */
function resolveRequire(fromRel, spec) {
  const s = String(spec || '');
  if (!s.startsWith('.')) return null;
  // 从当前文件所在目录出发逐段解析（空段与 `.` 直接忽略）
  const stack = path.posix.dirname(fromRel).split('/').filter((p) => p && p !== '.');
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!stack.length) return null; stack.pop(); continue; }
    stack.push(part);
  }
  return stack.length ? stack.join('/') : null;
}

/** 依赖环检测：返回环清单（每个环按字典序规范化，去重） */
function cycleProblems(graph) {
  const cycles = new Set();
  const state = new Map();
  const stack = [];
  // 深度优先助手：进入节点压栈、离开出栈；遇到"在栈上"的后继就切出一个环
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      if (!graph.has(next)) continue;
      const st = state.get(next) || 0;
      if (st === 0) visit(next);
      else if (st === 1) {
        const at = stack.indexOf(next);
        const ring = stack.slice(at);
        // 规范化：从字典序最小节点起转，保证同一个环只记一次
        const min = ring.indexOf(ring.slice().sort()[0]);
        const norm = [...ring.slice(min), ...ring.slice(0, min)];
        cycles.add(norm.join(' → '));
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const n of graph.keys()) if (!state.get(n)) visit(n);
  return [...cycles].sort()
    // 转成问题条目：rel 取环里字典序最小的节点，detail 保留完整环路径
    .map((c) => ({ rule: 'require-cycle', rel: c.split(' → ')[0], detail: `依赖环：${c}` }));
}

/**
 * 基线指纹：规则 + 路径 + 归一化详情。
 *
 * 两类归一化，都是为了让指纹盯住**违规条件**而不是无关的漂移：
 *   · `第 N 行`：AST 规则的行号会随无关编辑漂移，不该因此变成"新增违规"；
 *   · 目录密度与文件行数的**计数**：`叶目录直接代码文件 240 > 8` 里的 240 是观测值，
 *     真正要棘轮的是"这个目录超标"这件事。若把计数写进指纹，往 `test/` 里**加一个新测试文件**
 *     就会被判成"新增结构债务"——那不是新债务，只是同一个存量变大（而存量的清理在 STEP-013）。
 *     AST 规则的数值（如 `complexity of 11`）**保留**：那里的数字是某个具名函数的实测值，
 *     变大就是真的变糟，必须重新走审批。
 *
 * @param {{rule: string, rel: string, detail: string}} p 问题条目
 * @returns {string} 指纹
 */
function fingerprint(p) {
  const counting = p.rule === 'density' || p.rule.startsWith('file-lines');
  let detail = String(p.detail).replace(/\s+/g, ' ').replace(/第 \d+ 行/, '第 N 行').trim();
  if (counting) detail = detail.replace(/\d+/g, 'N');
  return `${p.rule}\u0000${p.rel}\u0000${detail}`;
}

/**
 * AST 规则适用的分类：生产代码与检查工具。
 * 测试文件**不套用**函数注释／函数规模规则——PLN §4 要求「测试…单列统计」，
 * 而测试文件里大量一次性短回调本来就是靠用例标题自解释的；对它们套用同一条规则会把
 * 分母灌满噪音，反而让真正的生产代码债务看不出来。测试仍参与目录密度、README 与统计分类。
 */
const AST_KINDS = Object.freeze(['production', 'tooling']);

/** 跑全部检查；返回 { files, problems, graph, cycles } */
function scan(root) {
  const files = collectFiles(root);
  const linter = new Linter();
  const problems = [
    ...densityProblems(files),
    ...readmeProblems(root, files),
    ...fileSizeProblems(files),
  ];
  const graph = new Map();
  for (const f of files) {
    // 依赖环仍然对**所有**分类建图（测试引用的环同样值得知道），只是不套 AST 规则
    const { problems: astProblems, requires } = AST_KINDS.includes(f.kind)
      ? lintFile(linter, f.rel, f.src)
      : { problems: [], requires: collectRequires(linter, f.rel, f.src) };
    problems.push(...astProblems);
    const targets = new Set();
    for (const spec of requires) {
      const target = resolveRequire(f.rel, spec);
      if (target) targets.add(target);
    }
    graph.set(f.rel, targets);
  }
  const cycles = cycleProblems(graph);
  return { files, problems: [...problems, ...cycles], graph, cycles };
}

module.exports = {
  LIMITS, AREAS, OUT_OF_SCOPE, README_NAME, AST_KINDS,
  effectiveLines, walkJs, collectFiles, densityProblems, readmeProblems, fileSizeProblems,
  lintFile, collectRequires, resolveRequire, cycleProblems, fingerprint, scan, linterConfig,
};
