'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { serveStatic } = require('../../../src/static');

test('real HTTP permits only the public cast document in same-origin frames; app/settings/SPA retain DENY, including 304', async t => {
  const server = http.createServer((req, res) => serveStatic(req, res, new URL(req.url, 'http://localhost').pathname, { webDir: path.join(__dirname, '..', '..', '..', 'web') }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const parse = value => new Map(value.split('; ').map(item => { const i = item.indexOf(' '); return [item.slice(0, i), item.slice(i + 1)]; }));
  const home = await fetch(base + '/'), baseline = parse(home.headers.get('content-security-policy'));
  for (const route of ['/ai-cast.html', '/ai-cast.html?from=mobile&panel=valid-ticket-0001', '/', '/m/', '/index.html', '/offline.html', '/ai-cast', '/ai-cast.html/extra']) {
    const response = await fetch(base + route), publicCast = route.split('?')[0] === '/ai-cast.html';
    if (response.status === 404) continue; // Missing dotted assets never fall back to the cast page.
    assert.equal(response.status, 200, route);
    const headers = response.headers, csp = parse(headers.get('content-security-policy'));
    assert.equal(csp.get('frame-ancestors'), publicCast ? "'self'" : "'none'", route);
    assert.equal(headers.get('x-frame-options'), publicCast ? 'SAMEORIGIN' : 'DENY', route);
    for (const [name, value] of baseline) if (name !== 'frame-ancestors') assert.equal(csp.get(name), value, route + ': ' + name);
    assert.doesNotMatch(csp.get('frame-ancestors'), /\*|https?:|data:/);
    const cached = await fetch(base + route, { headers: { 'If-None-Match': headers.get('etag') } });
    assert.equal(cached.status, 304, route); assert.equal(cached.headers.get('content-security-policy'), headers.get('content-security-policy'));
    assert.equal(cached.headers.get('x-frame-options'), headers.get('x-frame-options'));
  }
});
