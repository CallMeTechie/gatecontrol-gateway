'use strict';

// „Diese Seite eine Stunde erlauben“: Freigaben auf Zeit und zuletzt gesperrte Namen (docs/dns-cache.md).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { normalizeDns } = require('../src/dns/config');
const { DnsFilter } = require('../src/dns/dns');
const { Policy, Grants, RecentBlocked, ListManager, Resolver, parseListText, wire } = require('../src/dnsfilter-core');
const { FeatureManager, CAPABILITIES } = require('../src/features/manager');
const { createFeaturesRouter } = require('../src/api/routes/features');

const KID = 'aa:bb:cc:00:00:01';
const KID2 = 'aa:bb:cc:00:00:02';
const HOUR = 3600_000;
const L = (id) => ({ url: `https://lists.example/${id}.txt`, format: 'domains' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gc-grants-'));

let oldTz;
before(() => { oldTz = process.env.TZ; process.env.TZ = 'Europe/Berlin'; });
after(() => { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; });
const at = (hh, mm = 0) => new Date(2026, 10, 2, hh, mm).getTime(); // ein Montag

async function lists(skip = []) {
  const all = {
    ads: 'shop.example\ntracker.example\nboth.example\n',
    malware: 'evil.shop.example\nboth.example\nphish.example\n',
  };
  const m = new Map();
  for (const [id, t] of Object.entries(all)) if (!skip.includes(id)) m.set(id, (await parseListText(t, 'domains')).list);
  return m;
}

/** Policy mit einer Uhr und einer monotonen Uhr, die man getrennt stellt. */
async function setup({ grants = [], now = at(16), skip, profile = {}, ...extra } = {}) {
  const clock = { now, mono: 1000 };
  const cfg = normalizeDns({
    enabled: true, lists: { ads: L('ads'), malware: L('malware') }, danger: ['malware'], categories: { games: ['game.example'] },
    profiles: [{ id: 'std' }, { id: 'kids', lists: ['ads'], deny: ['never.example'], macs: [KID, KID2], ...profile }],
    grants, ...extra,
  });
  const g = new Grants({ now: () => clock.now, mono: () => clock.mono });
  g.set(cfg.grants);
  const policy = new Policy(cfg, { lists: await lists(skip), grants: g });
  const ask = (name, mac = KID) => policy.decide(name, mac, clock.now);
  const pass = (ms) => { clock.now += ms; clock.mono += ms; };
  return { clock, cfg, g, policy, ask, pass };
}
const grant = (pattern, { from = at(16), ms = HOUR, macs = [KID], ...o } = {}) => ({ macs, pattern, from, until: from + ms, ...o });

describe('dns grants: decision', () => {
  it('opens the domain with everything below it, for this device only', async () => {
    const { ask } = await setup({ grants: [grant('shop.example')] });
    assert.deepEqual(ask('shop.example'), { profileId: 'kids', action: 'allow', reason: 'grant', maxTtl: 60 });
    assert.equal(ask('pay.shop.example').reason, 'grant');
    assert.equal(ask('tracker.example').reason, 'list', 'everything else stays blocked');
    assert.equal(ask('notshop.example').reason, 'default', 'no match in the middle of a label');
    assert.equal(ask('shop.example', KID2).action, 'block', 'another device of the same profile');
    assert.equal(ask('shop.example', null).reason, 'default');
  });

  it('a grant of a subdomain does not open the domain above it', async () => {
    const { ask } = await setup({ grants: [grant('pay.shop.example')] });
    assert.equal(ask('pay.shop.example').action, 'allow');
    assert.equal(ask('shop.example').action, 'block');
    assert.equal(ask('img.shop.example').action, 'block');
  });

  it('a pause and the times of the profile are stronger', async () => {
    const night = { schedules: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '20:00', to: '07:00', block: 'all' }, { days: [1], from: '15:00', to: '17:00', block: 'categories', categories: ['games'] }] };
    const o = { ms: 12 * HOUR, overDeny: true, overDanger: true };
    const t = await setup({ grants: [grant('shop.example', o), grant('game.example', o)], profile: night });
    assert.equal(t.ask('shop.example').reason, 'grant');
    assert.equal(t.ask('game.example').reason, 'schedule_category');
    t.pass(4 * HOUR);
    assert.equal(t.ask('shop.example').reason, 'schedule');
    const p = await setup({ grants: [grant('shop.example', o)], pauses: [{ macs: [KID], until: at(18) }] });
    assert.equal(p.ask('shop.example').reason, 'paused');
  });

  it('"always blocked" only gives way to a grant with overDeny', async () => {
    assert.equal((await setup({ grants: [grant('never.example')] })).ask('never.example').reason, 'profile_deny');
    assert.equal((await setup({ grants: [grant('never.example', { overDeny: true })] })).ask('never.example').reason, 'grant');
  });

  it('safe search stays on', async () => {
    const r = (await setup({ grants: [grant('google.com')], profile: { safeSearch: true } })).ask('www.google.com');
    assert.equal(r.reason, 'grant');
    assert.ok(r.safeSearch);
  });
});

describe('dns grants: dangerous names', () => {
  it('a dangerous name below a granted domain stays blocked', async () => {
    const { ask, policy } = await setup({ grants: [grant('shop.example')] });
    assert.equal(ask('evil.shop.example').action, 'block');
    assert.equal(ask('x.evil.shop.example').action, 'block');
    assert.equal(policy.dangerous('evil.shop.example'), true, 'although the profile does not use the list');
    assert.equal(policy.dangerous('shop.example'), false);
  });

  it('on two lists: the harmless one named first does not hide the danger', async () => {
    const t = await setup({ grants: [grant('both.example')], profile: { lists: ['ads', 'malware'] } });
    assert.deepEqual(t.ask('both.example'), { profileId: 'kids', action: 'block', reason: 'list', list: 'ads' });
    assert.equal(t.policy.dangerous('both.example'), true);
  });

  it('a list that is not loaded counts as dangerous', async () => {
    const t = await setup({ grants: [grant('shop.example')], skip: ['malware'] });
    assert.equal(t.policy.dangerous('shop.example'), null);
    assert.equal(t.ask('shop.example').action, 'block');
  });

  it('a danger list this gateway cannot use, or none named at all: in doubt it stays blocked', async () => {
    const bad = {
      'not among the lists': { lists: { ads: L('ads') } },
      'http only': { lists: { ads: L('ads'), malware: { ...L('malware'), url: 'http://lists.example/m.txt' } } },
      'a format of a newer server': { lists: { ads: L('ads'), malware: { ...L('malware'), format: 'rpz' } } },
      'two, one unknown': { danger: ['malware', 'newlist'] },
      'no field': { danger: undefined },
      'a text': { danger: 'malware' },
      'no ids': { danger: [7] },
    };
    for (const [what, o] of Object.entries(bad)) {
      const t = await setup({ grants: [grant('shop.example')], skip: o.lists ? ['malware'] : [], ...o });
      assert.equal(t.ask('shop.example').action, 'block', what);
      assert.equal(t.policy.dangerous('shop.example'), null, what);
    }
    const none = await setup({ grants: [grant('shop.example')], danger: [] });
    assert.equal(none.ask('evil.shop.example').reason, 'grant', 'said explicitly: there are none');
  });

  it('always blocked and dangerous: a grant without overDanger leaves it always blocked', async () => {
    const o = { profile: { lists: ['ads'], deny: ['phish.example'] } };
    for (const more of [{}, { skip: ['malware'] }, { danger: undefined }]) {
      assert.equal((await setup({ ...o, ...more })).ask('phish.example').reason, 'profile_deny');
      assert.equal((await setup({ ...o, ...more, grants: [grant('phish.example', { overDeny: true })] })).ask('phish.example').reason, 'profile_deny', JSON.stringify(more));
      assert.equal((await setup({ ...o, ...more, grants: [grant('phish.example', { overDanger: true })] })).ask('phish.example').reason, 'profile_deny');
      assert.equal((await setup({ ...o, ...more, grants: [grant('phish.example', { overDeny: true, overDanger: true })] })).ask('phish.example').reason, 'grant');
    }
  });

  it('the TTL follows the grant that gives the right, not the longer one beside it', async () => {
    const t = await setup({ grants: [grant('shop.example'), grant('evil.shop.example', { ms: 5000, overDanger: true }), grant('never.example'), grant('x.never.example', { ms: 7000, overDeny: true })] });
    assert.equal(t.ask('evil.shop.example').maxTtl, 5);
    assert.equal(t.ask('x.never.example').maxTtl, 7);
    assert.equal(t.ask('shop.example').maxTtl, 60);
    t.pass(5000);
    assert.equal(t.ask('evil.shop.example').action, 'block');
  });

  it('only overDanger opens it', async () => {
    const t = await setup({ grants: [grant('phish.example', { overDanger: true })], profile: { lists: ['malware'] } });
    assert.equal(t.ask('phish.example').reason, 'grant');
  });
});

describe('dns grants: the end', () => {
  it('ends to the millisecond; the TTL never reaches past the last minute', async () => {
    const t = await setup({ grants: [grant('shop.example')] });
    t.pass(HOUR - 5000);
    assert.equal(t.ask('shop.example').maxTtl, 5);
    t.pass(4999);
    assert.equal(t.ask('shop.example').action, 'allow');
    t.pass(1);
    assert.equal(t.ask('shop.example').action, 'block');
  });

  it('a clock set back does not make it longer, not even when the config is applied again', async () => {
    const t = await setup({ grants: [grant('shop.example')] });
    t.pass(HOUR / 2);
    t.clock.now -= 5 * HOUR;
    t.g.set(t.cfg.grants);
    t.pass(HOUR / 2 - 1);
    assert.equal(t.ask('shop.example').action, 'allow');
    t.pass(1);
    assert.equal(t.ask('shop.example').action, 'block');
  });

  it('left out for a while and sent again after the clock was set back: no second hour', async () => {
    const t = await setup({ grants: [grant('shop.example')] });
    t.pass(HOUR - 1);
    t.clock.now -= 5 * HOUR;
    t.g.set([]);
    t.g.clear();
    t.g.set(t.cfg.grants);
    assert.equal(t.ask('shop.example').action, 'allow');
    t.pass(1);
    assert.equal(t.ask('shop.example').action, 'block');
    t.pass(37 * HOUR);
    t.g.set([]);
    assert.equal(t.g.ends.size, 0, 'not kept for ever');
  });

  it('a clock set forward ends it', async () => {
    const t = await setup({ grants: [grant('shop.example')] });
    t.clock.now += HOUR;
    assert.equal(t.ask('shop.example').action, 'block');
  });

  it('a clock far behind at the start: at most the duration it was given for', async () => {
    const t = await setup({ now: at(16) - 400 * 24 * HOUR, grants: [grant('shop.example')] });
    t.pass(HOUR - 1);
    assert.equal(t.ask('shop.example').action, 'allow');
    t.pass(1);
    assert.equal(t.ask('shop.example').action, 'block');
  });

  it('taken back: gone with the next config; seen too late: never starts', async () => {
    const t = await setup({ grants: [grant('shop.example')] });
    t.g.set([]);
    assert.equal(t.ask('shop.example').action, 'block');
    const late = await setup({ now: at(18), grants: [grant('shop.example')] });
    assert.equal(late.ask('shop.example').action, 'block');
  });

  it('domain and subdomain granted: the longer one counts, rights add up', async () => {
    const t = await setup({ grants: [grant('shop.example', { ms: 60_000, overDeny: true }), grant('pay.shop.example')] });
    assert.deepEqual(t.g.find('pay.shop.example', KID), { leftMs: HOUR, denyMs: 60_000, dangerMs: 0 });
    t.pass(60_000);
    assert.equal(t.g.find('pay.shop.example', KID).denyMs, 0);
    assert.equal(t.g.find('shop.example', KID), null);
    assert.equal(t.g.anyFor('x.pay.shop.example'), true);
    assert.equal(t.g.anyFor('shop.example'), false);
  });
});

describe('dns grants: config', () => {
  it('drops what is broken, endless, a wildcard or a bare ending', () => {
    const c = normalizeDns({
      lists: { malware: L('m') }, danger: ['malware', 'constructor', 'gone', 3], recent: 1,
      grants: [
        { macs: ['AA-BB-CC-00-00-01'], pattern: 'Shop.Example.', from: '2026-11-02T15:00:00Z', until: '2026-11-02T16:00:00Z', overDeny: 'yes' },
        grant('*.shop.example'), grant('com'), grant('shop.example', { ms: 37 * HOUR }), grant('shop.example', { ms: -1 }), grant('shop.example', { macs: ['x'] }), null, 'x', { ...grant('a.example'), until: 'bald' },
      ],
    });
    assert.deepEqual(c.grants, [{ macs: [KID], pattern: 'shop.example', from: Date.parse('2026-11-02T15:00:00Z'), until: Date.parse('2026-11-02T16:00:00Z'), overDeny: false, overDanger: false }]);
    assert.deepEqual(c.danger, ['malware', 'constructor', 'gone', '?'], 'an unknown one stays: not loaded counts as dangerous');
    for (const danger of [undefined, null, 'malware', { malware: true }]) assert.equal(normalizeDns({ danger }).danger, null);
    assert.deepEqual(normalizeDns({ danger: [] }).danger, []);
    assert.equal(c.recent, false);
    const none = normalizeDns({ enabled: true });
    assert.deepEqual([none.grants, none.danger, none.recent], [[], null, false], 'an older server');
  });

  it('the capability is reported', () => assert.ok(CAPABILITIES.includes('dns-grants')));

  it('the copy for the next start carries no granted page', async () => {
    const dir = tmp();
    const noop = { apply: async () => {}, stop() {}, telemetry: () => null };
    const applied = [];
    const part = { ...noop, apply() {} };
    const m = new FeatureManager({
      netwatch: part, inetq: part, presence: part, ups: part, wlanguard: part, wlansensor: part, ssh: part,
      dns: { ...noop, apply: async (c) => { applied.push(c); } }, stateDir: dir,
    });
    await m.apply({ dns: { enabled: true, grants: [grant('secret-page.example')], recent: true, profiles: [{ id: 'std' }] } });
    assert.equal(applied[0].grants.length, 1);
    const file = fs.readFileSync(path.join(dir, 'features-boot.json'), 'utf8');
    assert.ok(!file.includes('secret-page'));
    assert.equal(JSON.parse(file).dns.recent, true);
  });
});

describe('dns grants: recently blocked', () => {
  it('few, short, newest first, each name once, per device', () => {
    let mono = 0;
    const r = new RecentBlocked({ mono: () => mono, max: 3, maxClients: 2 });
    for (const n of ['a.example', 'b.example', 'a.example', 'c.example', 'd.example']) { mono += 1000; r.note(KID, n, 'ads'); }
    assert.deepEqual(r.read(KID).map((e) => [e.name, e.agoMs]), [['d.example', 0], ['c.example', 1000], ['a.example', 2000]]);
    assert.deepEqual(r.read(KID2), []);
    assert.deepEqual(r.read(null), []);
    r.note(null, 'x.example', 'ads');
    assert.equal(r.clients.size, 1, 'an unknown device is not remembered');
    mono += 599_000;
    assert.deepEqual(r.read(KID).map((e) => e.name), ['d.example']);
    mono += 1000;
    r.prune();
    assert.equal(r.clients.size, 0, 'really forgotten, not only hidden');
    for (const k of ['k1', 'k2', 'k3']) r.note(k, 'a.example', 'ads');
    assert.deepEqual([...r.clients.keys()], ['k2', 'k3']);
  });

  const filter = async (extra = {}) => {
    const ips = { '192.0.2.1': KID, '192.0.2.2': KID2 };
    const text = { ads: 'shop.example\ntracker.example\n', malware: 'evil.shop.example\n' };
    const clock = { now: Date.now(), mono: 0 };
    const f = new DnsFilter({
      reporter: { post: async () => ({ ok: true }) }, stateDir: tmp(), serverUrl: 'https://gc.example.net', port: 0, now: () => clock.now, mono: () => clock.mono,
      addresses: () => [], neighbors: { macFor: async (ip) => ips[ip] || null }, localSuffixes: [],
      lists: new ListManager({ stateDir: tmp(), rand: () => 0, now: () => clock.now, fetch: async () => { throw Object.assign(new Error('x'), { code: 'network' }); } }),
      upstreamFactory: () => ({
        state: { provider: 'quad9', dohDownUntil: 0 }, close() {}, local: async () => { throw new Error('x'); },
        query: async (w) => { const p = wire.parseQuery(w); return { wire: wire.buildResponse(p, { answers: [{ name: p.name, type: wire.TYPE.A, ttl: 86400, rdata: wire.ipv4Rdata('192.0.2.80') }] }), via: 'doh' }; },
      }),
    });
    const conf = (o = {}) => normalizeDns({
      enabled: true, lists: { ads: L('ads'), malware: L('malware') }, danger: ['malware'], recent: true,
      profiles: [{ id: 'std' }, { id: 'kids', lists: ['ads'], deny: ['never.example'], macs: [KID, KID2] }], ...extra, ...o,
    });
    await f.apply(conf());
    for (const [id, t] of Object.entries(text)) f.lists.lists.set(id, (await parseListText(t, 'domains')).list);
    f._rebuildPolicy();
    const ask = async (name, ip = '192.0.2.1') => {
      const r = wire.parseResponse(await f._handle(wire.buildQuery({ id: 1, name, qtype: wire.TYPE.A }), { ip, udp: true }));
      return { ip: [...r.answers[0].rdata].join('.'), ttl: r.answers[0].ttl };
    };
    return { f, conf, ask, clock };
  };

  it('through the whole filter: blocked → noted → granted with a short TTL → ended', async () => {
    const { f, ask, clock } = await filter();
    assert.ok(f.lists.used.has('malware'), 'the danger list is loaded although no profile uses it');
    await ask('tracker.example'); await ask('never.example'); await ask('fine.example'); await ask('evil.shop.example');
    await ask('shop.example', '192.0.2.2');
    assert.deepEqual(f.recentBlocked(KID).entries.map((e) => [e.name, e.list, e.danger]), [['evil.shop.example', 'ads', true], ['tracker.example', 'ads', false]]);
    assert.deepEqual(f.recentBlocked(KID2).entries.map((e) => e.name), ['shop.example']);
    assert.deepEqual(f.recentBlocked('nope'), { error: 'invalid_mac' });
    assert.deepEqual(f.recentBlocked(undefined), { error: 'invalid_mac' });
    assert.ok(!JSON.stringify([f.telemetry(), f.featureTelemetry()]).includes('tracker.example'), 'never in the telemetry');

    f.grants.set([grant('shop.example', { from: clock.now })]);
    assert.deepEqual(await ask('pay.shop.example'), { ip: '192.0.2.80', ttl: 60 });
    assert.deepEqual(await ask('evil.shop.example'), { ip: '0.0.0.0', ttl: 60 });
    assert.equal((await ask('pay.shop.example', '192.0.2.2')).ip, '0.0.0.0');
    assert.equal((await ask('fine.example')).ttl, 86400, 'only answers of a grant are shortened');
    clock.now += HOUR; clock.mono += HOUR;
    assert.equal((await ask('pay.shop.example')).ip, '0.0.0.0');
    f.stop();
  });

  it('a config that arrives while a list is being loaded does not throw the list away', async () => {
    let go;
    const gate = new Promise((r) => { go = r; });
    const fetch = async (_u, dest) => { await gate; fs.writeFileSync(dest, 'phish.example\n'); return { status: 200, bytes: 14, sha256: 'x', etag: null, lastModified: null }; };
    const m = new ListManager({ stateDir: tmp(), fetch, rand: () => 0 });
    await m.setWanted({ malware: { ...L('malware'), sha256: null } }, new Set(['malware']));
    const loading = m.refreshDue();
    await new Promise((r) => setImmediate(r));
    await m.setWanted({ malware: { ...L('malware'), sha256: null } }, new Set(['malware']));
    go();
    await loading;
    assert.ok(m.lists.has('malware'));
  });

  it('two devices ask the same name at the same time: each gets its own answer', async () => {
    const { f, ask, clock } = await filter();
    f.grants.set([grant('shop.example', { from: clock.now })]);
    const r = await Promise.all(['192.0.2.1', '192.0.2.2', '192.0.2.1', '192.0.2.2'].map((ip) => ask('shop.example', ip)));
    assert.deepEqual(r.map((x) => x.ip), ['192.0.2.80', '0.0.0.0', '192.0.2.80', '0.0.0.0']);
    f.stop();
  });

  it('switched off: nothing is noted and what was there is gone; grants end with the filter', async () => {
    const { f, conf, ask, clock } = await filter();
    await ask('tracker.example');
    await f.apply(conf({ recent: false, grants: [grant('shop.example', { from: clock.now })] }));
    assert.equal(f.recent.clients.size, 0);
    await ask('tracker.example');
    assert.equal(f.recent.clients.size, 0);
    assert.ok(f.grants.find('shop.example', KID));
    await f.apply(normalizeDns({ enabled: false }));
    assert.equal(f.grants.find('shop.example', KID), null);
    f.stop();
  });

  it('a resolver without `recent` and grants works as before', async () => {
    const cfg = { alwaysAllow: [], categories: {}, defaultProfile: 's', pauses: [], extensions: [], profiles: [{ id: 's', allow: [], deny: [], lists: ['ads'], schedules: [], macs: [] }] };
    const policy = new Policy(cfg, { lists: await lists() });
    const r = new Resolver({ getPolicy: () => policy, upstream: {} });
    assert.ok(await r.handle(wire.buildQuery({ id: 1, name: 'shop.example', qtype: 1 }), { ip: '192.0.2.1' }));
    assert.equal(policy.dangerous('phish.example'), null, 'nobody said which lists are dangerous');
  });
});

describe('dns grants: POST /api/dns/recent', () => {
  let server; let base;
  const dns = { cfg: { enabled: false }, recentBlocked: (m) => (m === KID ? { entries: [{ name: 'a.example' }] } : { error: 'invalid_mac' }) };
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', createFeaturesRouter({ featureMgr: { dns, cache: {}, netwatch: {}, inetq: {} } }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/api/dns/recent`;
  });
  after(() => new Promise((r) => server.close(r)));

  it('off, not wanted, without a device, with one', async () => {
    const call = async (b) => { const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
    assert.deepEqual(await call({ mac: KID }), [503, { error: 'feature_disabled' }]);
    dns.cfg = { enabled: true };
    assert.deepEqual(await call({ mac: KID }), [403, { error: 'recent_disabled' }]);
    dns.cfg.recent = true;
    assert.deepEqual(await call({}), [400, { error: 'invalid_mac' }]);
    assert.deepEqual(await call({ mac: KID }), [200, { entries: [{ name: 'a.example' }] }]);
  });
});
