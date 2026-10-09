'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../../../../../..');

/** Evaluate unchanged source with explicit dependency substitutes; never write it. */
function evaluate(rel, overrides = {}, extra = {}) {
  const abs = path.join(root, rel);
  const realRequire = createRequire(abs);
  const module = { exports: {} };
  /** Resolve only declared replacements, leaving normal module resolution intact. */
  const requireForProbe = (name) => Object.hasOwn(overrides, name) ? overrides[name] : realRequire(name);
  requireForProbe.main = module;
  vm.runInNewContext(fs.readFileSync(abs, 'utf8'), {
    require: requireForProbe, module, exports: module.exports,
    __dirname: path.dirname(abs), __filename: abs, console, process, ...extra,
  }, { filename: abs });
  return module.exports;
}

/** Model a two-file extensionless require cycle through the real full scanner. */
function cycleProbe() {
  const virtualRoot = path.join(root, '__virtual_cycle_only__');
  const files = new Map([
    [path.join(virtualRoot, 'src/a.js'), "module.exports = require('./b');"],
    [path.join(virtualRoot, 'src/b.js'), "module.exports = require('./a');"],
  ]);
  const fakeFs = {
    /** Enumerate the two synthetic source files without creating them. */
    readdirSync(dir) {
      if (dir !== path.join(virtualRoot, 'src')) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      /** Return the minimal Dirent surface required by the scanner. */
      return ['a.js', 'b.js'].map((name) => ({ name,
        /** Synthetic entries are files, never directories. */
        isDirectory() { return false; },
      }));
    },
    /** Source and README presence is controlled by this fixture alone. */
    existsSync(file) { return files.has(file) || file.endsWith('README.md'); },
    /** Return synthetic source; reject unexpected reads. */
    readFileSync(file) { if (!files.has(file)) throw new Error('unexpected read'); return files.get(file); },
  };
  const scanner = evaluate('scripts/checks/backend/structure.js', { 'node:fs': fakeFs });
  const result = scanner.scan(virtualRoot);
  // Emit graph edges as JSON arrays to expose node/target filename mismatches.
  const graph = [...result.graph].map(([file, edges]) => [file, [...edges]]);
  return { expectedCycles: 1, actualCycles: result.cycles.length, graph };
}

/** Supply a complete 100% API-family report while varying child termination. */
function coverageProbe(child, reportPresent = true) {
  const family = require(path.join(root, 'scripts/coverage-gate.js')).familyFiles();
  /** Each real family path receives valid raw counters in the isolated report. */
  const report = family.map((rel) => `SF:${rel}\nLF:1\nLH:1\nBRF:1\nBRH:1\nFNF:1\nFNH:1\nend_of_record`).join('\n');
  const sandbox = path.join(root, '__virtual_coverage_only__');
  const reportPath = path.join(sandbox, 'lcov.info');
  let exitCode = null;
  const output = [];
  const fakeFs = {
    ...fs,
    /** Avoid creating a real coverage directory. */
    mkdtempSync() { return sandbox; },
    /** Limit simulated presence to the synthetic report. */
    existsSync(file) { return file === reportPath ? reportPresent : fs.existsSync(file); },
    /** Serve virtual LCOV, keeping all real source reads unchanged. */
    readFileSync(file, options) { return file === reportPath ? report : fs.readFileSync(file, options); },
    /** No filesystem removal is performed by this probe. */
    rmSync(file) { if (file !== sandbox) throw new Error('unexpected cleanup target'); },
  };
  evaluate('scripts/coverage-gate.js', {
    'node:fs': fakeFs,
    'node:child_process': { /** Return a controlled termination, never spawn. */ spawnSync() { return child; } },
  }, {
    process: { argv: ['node', 'coverage-gate.js'], execPath: process.execPath,
      /** Capture exit without ending this independent runner. */ exit(code) { exitCode = code; } },
    console: {
      /** Retain success/failure output for the assertion record. */ log(...args) { output.push(args.join(' ')); },
      /** Retain diagnostics without producing noisy terminal output. */ error(...args) { output.push(args.join(' ')); },
    },
  });
  // Detect the actual success claim, ignoring only cosmetic leading whitespace.
  const claimedPass = output.some((line) => line.trimStart().startsWith('✓ 覆盖率门禁通过'));
  return { childStatus: child.status, childSignal: child.signal || null,
    childError: child.error?.code || null, reportPresent, exitCode,
    claimedPass };
}

/** Re-run the exact path guard while only the ignored runtime saves path is absent. */
function cleanDataProbe() {
  const results = [];
  const fakeFs = { ...fs,
    /** Do not remove user saves; simulate absence only in this VM. */
    existsSync(file) { return path.resolve(file) === path.join(root, 'saves') ? false : fs.existsSync(file); },
  };
  evaluate('test/backend/contracts/dirname-path-targets.test.js', {
    'node:fs': fakeFs,
    /** Execute each synchronous guard and report assertion differences. */
    'node:test': (name, fn) => {
      try { fn(); results.push({ name, passed: true }); }
      catch (error) { results.push({ name, passed: false, actual: error.actual, expected: error.expected }); }
    },
  });
  return results;
}

/** Exercise the real recovery dispatcher via HTTP with IO denied on one virtual path. */
async function recoveryProbe() {
  const { dispatchProfileRoutes } = require(path.join(root, 'src/api/routing/route-dispatcher.js'));
  const saveDir = path.join(root, '__virtual_unreadable_saves_only__');
  const originalRead = fs.readdirSync;
  const api = { saveDir,
    /** Serialize the unchanged route response to the isolated HTTP client. */
    json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); },
  };
  /** Dispatch only the two explicit management endpoints; capture real errors as 500. */
  const server = http.createServer(async (req, res) => {
    try { await dispatchProfileRoutes(api, req, res, req.url, new URLSearchParams(), req.method, true); }
    catch (error) { api.json(res, 500, { code: error.code || 'UNKNOWN' }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  /** Inject EACCES only for a synthetic path; all other reads are untouched. */
  fs.readdirSync = function readWithFault(dir, options) {
    if (String(dir) === saveDir) throw Object.assign(new Error('fixture permission denied'), { code: 'EACCES' });
    return originalRead.call(fs, dir, options);
  };
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = await fetch(`${base}/api/import/recoveries`);
    const retry = await fetch(`${base}/api/import/recoveries/retry`, { method: 'POST' });
    return { expectedGet: 500, actualGet: get.status, getBody: await get.json(),
      expectedRetry: 500, actualRetry: retry.status, retryBody: await retry.json() };
  } finally {
    fs.readdirSync = originalRead;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
}

/** Independently count existing structural findings without updating the baseline. */
function structureInventory() {
  const scanner = require(path.join(root, 'scripts/checks/backend/structure.js'));
  const result = scanner.scan(root);
  const counts = {};
  for (const problem of result.problems) {
    if (!problem.advisory) counts[problem.rule] = (counts[problem.rule] || 0) + 1;
  }
  const longSource = "const marker = '/*';\n" + 'void 0;\n'.repeat(501);
  const oldSize = { rule: 'file-lines', rel: 'src/a.js', detail: '有效行 501 > 500' };
  const newSize = { ...oldSize, detail: '有效行 5000 > 500' };
  // Keep density observations separate from function-level findings.
  const densities = result.problems.filter((problem) => problem.rule === 'density');
  const affectedScripts = ['scripts/lint.js', 'scripts/coverage-gate.js', 'scripts/check-guards.js', 'scripts/eval/quality-bench.js'];
  // Compare the known in-scope tooling paths with the scanner's actual file set.
  const excluded = affectedScripts.filter((name) => {
    // Matching a relative path is sufficient to establish inclusion in this scan.
    return !result.files.some((file) => file.rel === name);
  });
  return { files: result.files.length, counts,
    densities,
    effectiveLines: { expected: 502, actual: scanner.effectiveLines(longSource) },
    growthFingerprintUnchanged: scanner.fingerprint(oldSize) === scanner.fingerprint(newSize),
    excluded };
}

/** Run non-mutating acceptance counterexamples and emit one portable JSON record. */
async function main() {
  const results = {
    source: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    runtime: process.version, timestamp: new Date().toISOString(),
    cycle: cycleProbe(),
    coverage: {
      successControl: coverageProbe({ status: 0, stdout: 'ℹ fail 0\nall files | 100.00 | 100.00 | 100.00', stderr: '' }),
      nonzeroExit: coverageProbe({ status: 7, stdout: '', stderr: 'fixture crash after report' }),
      signal: coverageProbe({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }),
      error: coverageProbe({ status: null, error: { code: 'ENOBUFS' }, stdout: '', stderr: '' }),
      missingReportControl: coverageProbe({ status: 0, stdout: '', stderr: '' }, false),
    },
    cleanData: cleanDataProbe(), recovery: await recoveryProbe(), structure: structureInventory(),
  };
  console.log(JSON.stringify(results, null, 2));
}

// Probe execution errors must not masquerade as completed evidence.
main().catch((error) => { console.error(error); process.exitCode = 1; });
