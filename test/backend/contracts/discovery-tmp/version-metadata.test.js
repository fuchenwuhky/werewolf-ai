'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sourceFiles } = require('../../../../scripts/verify-packages');

test('关于页版本来自真实 meta，三种制品携带并核验唯一版本文件', () => {
  const root = path.join(__dirname, '..', '..', '..', '..', '.');
  assert.ok(sourceFiles().includes('release-version.json'));
  const desktop = require('../../../../desktop/package.json');
  assert.ok(desktop.build.extraResources.some(r => r.from === '../release-version.json' && r.to === 'server/release-version.json'));
  for (const script of ['build-app.js', 'build-win.js']) {
    const source = fs.readFileSync(path.join(root, 'scripts', script), 'utf8');
    assert.match(source, /\['server\.js', 'package\.json', 'release-version\.json'/, script);
  }
  for (const file of ['web/app.js', 'web/m/m.js']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(source, /state\.meta\??\.version/, file);
    assert.doesNotMatch(source, /const APP_VERSION\s*=/, '客户端不得另写产品版本');
  }
});
