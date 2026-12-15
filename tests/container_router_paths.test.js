'use strict';

// Pfad-Routen im Router (docs/feature-con10er-integration.md, 5.3): längster
// Präfix an der Segmentgrenze, strip_prefix, sonst das Standardziel.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Router, selectTarget, prefixMatches, normalizePaths, MAX_PATHS } = require('../src/core/proxy/router');
const { createHttpProxy } = require('../src/core/proxy/http');

const route = (paths) => ({ id: 1, domain: 'shop.example.de', target_lan_host: 'shop-web-1', target_lan_port: 8080, paths });

describe('router: path routes', () => {
  it('segment boundary: /api matches /api and /api/x, not /apix', () => {
    assert.equal(prefixMatches('/api', '/api'), true);
    assert.equal(prefixMatches('/api', '/api/x'), true);
    assert.equal(prefixMatches('/api', '/apix'), false);
    assert.equal(prefixMatches('/', '/anything'), true);
  });

  it('longest matching prefix wins, regardless of order', () => {
    const r = new Router();
    r.setRoutes([route([
      { prefix: '/api', target_host: 'api-1', target_port: 3000 },
      { prefix: '/api/v2', target_host: 'api2-1', target_port: 3001 },
    ])]);
    const e = r.resolve('shop.example.de');
    assert.deepEqual(selectTarget(e, '/api/v2/users?x=1'), { host: 'api2-1', port: 3001, prefix: '/api/v2', stripPrefix: false, url: '/api/v2/users?x=1' });
    assert.equal(selectTarget(e, '/api/v1').host, 'api-1');
    assert.equal(selectTarget(e, '/api/v2x').host, 'api-1');
    assert.equal(selectTarget(e, '/apix').host, 'shop-web-1');
    assert.equal(selectTarget(e, '/').host, 'shop-web-1');
  });

  it('strip_prefix removes the prefix and keeps the query; result is at least /', () => {
    const e = new Router();
    e.setRoutes([route([{ prefix: '/api/', target_host: 'api-1', target_port: 3000, strip_prefix: true }])]);
    const t = e.resolve('shop.example.de');
    assert.equal(selectTarget(t, '/api').url, '/');
    assert.equal(selectTarget(t, '/api?a=1').url, '/?a=1');
    assert.equal(selectTarget(t, '/api/users/7').url, '/users/7');
    assert.equal(selectTarget(t, '/apiusers').url, '/apiusers', 'no match, untouched');
  });

  it('drops invalid, duplicate and surplus entries', () => {
    const list = normalizePaths([
      { prefix: 'api', target_host: 'a', target_port: 1 },
      { prefix: '/a/../b', target_host: 'a', target_port: 1 },
      { prefix: '/ok', target_host: 'bad host', target_port: 1 },
      { prefix: '/ok', target_host: 'a', target_port: 70000 },
      { prefix: '/ok', target_host: 'a', target_port: 80 },
      { prefix: '/ok/', target_host: 'b', target_port: 80 },
    ]);
    assert.deepEqual(list, [{ prefix: '/ok', host: 'a', port: 80, stripPrefix: false }]);
    const many = Array.from({ length: MAX_PATHS + 5 }, (_, i) => ({ prefix: `/p${i}`, target_host: 'a', target_port: 80 }));
    assert.equal(normalizePaths(many).length, MAX_PATHS);
  });

  it('a route without paths keeps its old entry shape (home profile)', () => {
    const r = new Router();
    r.setRoutes([{ id: 2, domain: 'nas.lan', target_lan_host: '192.168.1.10', target_lan_port: 5001 }]);
    assert.equal('paths' in r.resolve('nas.lan'), false);
  });
});

describe('http proxy: path routes end to end', () => {
  let backends = [];
  let proxy;
  let proxyPort;
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const get = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxyPort, path, headers: { host: 'shop.example.de' } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject);
  });

  before(async () => {
    const mk = (name) => http.createServer((req, res) => { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(`${name} ${req.url}`); });
    backends = [mk('web'), mk('api'), mk('v2')];
    const [pWeb, pApi, pV2] = await Promise.all(backends.map(listen));
    const router = new Router();
    router.setRoutes([{
      id: 1, domain: 'shop.example.de', target_lan_host: '127.0.0.1', target_lan_port: pWeb,
      paths: [
        { prefix: '/api', target_host: '127.0.0.1', target_port: pApi, strip_prefix: true },
        { prefix: '/api/v2', target_host: '127.0.0.1', target_port: pV2, strip_prefix: false },
      ],
    }]);
    proxy = createHttpProxy({ router });
    proxyPort = await listen(proxy);
  });
  after(() => { proxy.close(); for (const b of backends) b.close(); });

  it('routes by longest prefix and strips when asked', async () => {
    assert.deepEqual(await get('/index.html'), { status: 200, body: 'web /index.html' });
    assert.deepEqual(await get('/api/items?x=1'), { status: 200, body: 'api /items?x=1' });
    assert.deepEqual(await get('/api'), { status: 200, body: 'api /' });
    assert.deepEqual(await get('/api/v2/a'), { status: 200, body: 'v2 /api/v2/a' });
    assert.deepEqual(await get('/apix'), { status: 200, body: 'web /apix' });
  });
});
