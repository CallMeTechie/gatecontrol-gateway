'use strict';

// Themenprüfung (manager.js: accounts[].topics), „Korrigieren“ (fix.js, POST /api/mqtt/fix) und
// gc.lan.neighbors (netProxy.js) – Szenarien aus dem Reiter MQTT: von Hand angelegtes Konto + Tasmota.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const EventEmitter = require('node:events');
const express = require('express');
const broker = require('../src/edge/mqtt/broker');
const { MqttManager, watchedAccounts, SILENT_MS } = require('../src/edge/mqtt/manager');
const fix = require('../src/edge/mqtt/fix');
const { createMqttRouter } = require('../src/api/routes/mqtt');
const { PluginNet } = require('../src/edge/netProxy');
const { makeLanGuard } = require('../src/edge/lanGuard');
const { NET_APIS } = require('../src/edge/remote');

class FakeClient extends EventEmitter {
  constructor(o, deny = new Set()) { super(); this.o = o; this.connected = false; this.subs = []; this.unsubs = []; this.deny = deny; }
  async connect() { this.connected = true; }
  async subscribe(f) { if (this.deny.has(f)) throw Object.assign(new Error('refused'), { code: 'denied' }); this.subs.push(f); return [0]; }
  async unsubscribe(f) { this.unsubs.push(f); }
  async publish() {}
  end() { this.connected = false; }
}

const TASMOTA_ACL = [{ access: 'readwrite', topic: 'tasmota/steckdose1/#' }];

async function topicManager(accounts, deny = new Set()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-mqtt-'));
  const clients = [];
  let t = Date.parse('2026-01-01T10:00:00Z');
  const m = new MqttManager({ dir, getLanAddrs: () => ['192.168.1.10'], clientFactory: (o) => { const c = new FakeClient(o, deny); clients.push(c); return c; }, now: () => t });
  await m.apply({ enabled: true, tls: false, accounts, pluginTopics: { 'gatecontrol-smarthome': ['tasmota/#', 'shellies/#'] } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const main = clients.find((c) => c.o.clientId.startsWith('gc-edge-host-'));
  const watch = () => clients.filter((c) => c.o.clientId.startsWith('gc-edge-watch-')).at(-1);
  const log = (line) => main.emit('message', '$SYS/broker/log/N', Buffer.from(`1700000000: ${line}`), {});
  const tick = (ms) => { t += ms; };
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  const done = async () => { await m.stop(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { m, main, watch, log, tick, settle, done, dir };
}

test('Gerätekonten der Themenprüfung: Schreibthema mit dem Kontonamen als Ebene', () => {
  const w = watchedAccounts([
    { user: 'steckdose1', acl: TASMOTA_ACL },
    { user: 'shelly-flur', acl: [{ access: 'readwrite', topic: 'devices/shelly-flur/#' }, { access: 'readwrite', topic: 'shellies/shelly-flur/#' }] },
    { user: 'homeassistant', acl: [{ access: 'readwrite', topic: 'tasmota/#' }, { access: 'read', topic: 'shellies/#' }] },
    { user: 'leser', acl: [{ access: 'read', topic: 'devices/leser/#' }] },
  ]);
  assert.deepStrictEqual([...w.keys()], ['steckdose1', 'shelly-flur'], 'Programme (tasmota/#) und nur lesende Konten prüft niemand');
  assert.deepStrictEqual(w.get('shelly-flur'), ['devices/shelly-flur/#', 'shellies/shelly-flur/#']);
});

test('ACL: das interne Konto liest die Schreibthemen der Gerätekonten (nur lesen, keine doppelten Zeilen)', () => {
  const acl = broker.buildAcl([{ user: 'steckdose1', acl: TASMOTA_ACL }], ['tasmota/#'], ['tasmota/steckdose1/#', 'tasmota/#']);
  const block = acl.split('\n\n').find((b) => b.startsWith('user gc-edge')).split('\n');
  assert.deepStrictEqual(block, ['user gc-edge', 'topic read $SYS/broker/clients/connected', 'topic read $SYS/broker/log/N', 'topic readwrite tasmota/#', 'topic read tasmota/steckdose1/#']);
  // ohne Themenprüfung wie bisher
  assert.ok(!broker.buildAcl([], ['tasmota/#']).includes('topic read tasmota/'));
});

test('Szenario Nutzer: von Hand angelegtes Konto, Tasmota mit Full Topic tasmota/%topic%/%prefix%/ → ok', async () => {
  const { m, watch, log, tick, settle, done, dir } = await topicManager([{ user: 'steckdose1', hash: 'x', acl: TASMOTA_ACL }]);
  try {
    assert.match(fs.readFileSync(path.join(dir, 'acl'), 'utf8'), /^topic read tasmota\/steckdose1\/#$/m);
    m.checkTopics();
    await settle();
    const w = watch();
    assert.ok(w, 'zweite Verbindung für die Themenprüfung');
    assert.deepStrictEqual(w.subs, ['tasmota/steckdose1/#']);
    assert.ok(w !== m.client, 'nicht die Verbindung der Edge-Teile (Mosquitto liefert überlappende Abos doppelt)');
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'steckdose1').");
    assert.strictEqual(m.status().accounts[0].topics, null, 'gerade verbunden: noch kein Urteil');
    // ein altes, gespeichertes LWT zählt nicht – das frische schon
    w.emit('message', 'tasmota/steckdose1/tele/LWT', Buffer.from('Online'), { retain: true });
    tick(1000);
    w.emit('message', 'tasmota/steckdose1/tele/LWT', Buffer.from('Online'), { retain: false });
    tick(SILENT_MS + 1000);
    assert.strictEqual(m.status().accounts[0].topics, 'ok');
  } finally { await done(); }
});

test('Falsches Full Topic (%prefix%/%topic%/): verbunden, aber nichts auf den erlaubten Themen → silent, Statusmeldung', async () => {
  const { m, watch, log, tick, settle, done } = await topicManager([{ user: 'steckdose1', hash: 'x', acl: TASMOTA_ACL }, { user: 'leer', hash: 'x', acl: [] }]);
  try {
    m.checkTopics();
    await settle();
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'steckdose1').");
    const changes = [];
    m.onChange = () => changes.push(m.status());
    // tele/steckdose1/LWT lehnt der Broker ab – die Prüfung sieht nichts
    tick(SILENT_MS - 1000);
    m.checkTopics();
    assert.strictEqual(changes.length, 0, 'vor Ablauf kein Urteil');
    tick(2000);
    m.checkTopics();
    assert.strictEqual(changes.length, 1, 'eine Statusmeldung, sobald es auf gesperrte Themen sendet');
    assert.deepStrictEqual(changes[0].accounts.map((a) => [a.user, a.topics]), [['steckdose1', 'silent'], ['leer', null]]);
    m.checkTopics();
    assert.strictEqual(changes.length, 1, 'unverändert: keine weitere Meldung');
    // nach „Korrigieren“ verbindet Tasmota neu und meldet sich auf den richtigen Themen
    log('Client tasmota_ABC123 [192.168.1.50:51000] disconnected.');
    assert.strictEqual(m.status().accounts[0].topics, null);
    tick(5000);
    log("New client connected from 192.168.1.50:51001 as tasmota_ABC123 (p4, c1, k30, u'steckdose1').");
    watch().emit('message', 'tasmota/steckdose1/tele/LWT', Buffer.from('Online'), { retain: false });
    m.checkTopics();
    assert.strictEqual(m.status().accounts[0].topics, 'ok');
  } finally { await done(); }
});

test('Themenprüfung: abgelehntes Abo (ACL noch nicht neu geladen) wird wiederholt, vorher kein Urteil', async () => {
  const deny = new Set(['tasmota/steckdose1/#']);
  const { m, watch, log, tick, settle, done } = await topicManager([{ user: 'steckdose1', hash: 'x', acl: TASMOTA_ACL }], deny);
  try {
    const w = watch();
    assert.deepStrictEqual(w.subs, []);
    m.checkTopics();
    await settle();
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'steckdose1').");
    tick(SILENT_MS * 2);
    assert.strictEqual(m.status().accounts[0].topics, null, 'ohne Abo kein „silent“');
    deny.clear();
    m.checkTopics();
    await settle();
    assert.deepStrictEqual(w.subs, ['tasmota/steckdose1/#']);
    tick(SILENT_MS + 1);
    assert.strictEqual(m.status().accounts[0].topics, 'silent', 'gezählt ab dem Abo');
    // Konto weg → Abo weg, zweite Verbindung zu
    await m.apply({ enabled: true, tls: false, accounts: [], pluginTopics: {} });
    assert.strictEqual(w.connected, false);
  } finally { await done(); }
});

/** Ein Gerät als Funktion für fix.js: route(req) → { status, headers?, json?, text? }. */
function fakeDevice(route) {
  const calls = [];
  const request = async (o) => {
    calls.push(o);
    const r = await route(o);
    return { status: r.status, headers: r.headers || {}, text: r.json !== undefined ? JSON.stringify(r.json) : (r.text || '') };
  };
  return { calls, request };
}

test('Korrigieren: Tasmota bekommt Topic = Konto und Full Topic tasmota/%topic%/%prefix%/ (mit Gerätepasswort)', async () => {
  const pw = 'geraet-geheim';
  const dev = fakeDevice((o) => {
    if (o.path === '/shelly') return { status: 404, text: 'nope' };
    if (o.path === '/cm?cmnd=Status') return { status: 401, text: '' };
    if (o.path === '/cm') {
      const body = new URLSearchParams(o.body);
      if (body.get('password') !== pw) return { status: 401 };
      return { status: 200, json: { Topic: 'steckdose1', FullTopic: 'tasmota/%topic%/%prefix%/' } };
    }
    return { status: 404 };
  });
  await assert.rejects(fix.fixDevice({ ip: '192.168.1.50', user: 'steckdose1', acl: TASMOTA_ACL, request: dev.request }), (e) => e.code === 'auth_required');
  await assert.rejects(fix.fixDevice({ ip: '192.168.1.50', user: 'steckdose1', acl: TASMOTA_ACL, password: 'falsch', request: dev.request }), (e) => e.code === 'auth_failed' && !e.message.includes('falsch'));
  const r = await fix.fixDevice({ ip: '192.168.1.50', user: 'steckdose1', acl: TASMOTA_ACL, password: pw, request: dev.request });
  assert.deepStrictEqual(r, { ok: true, family: 'tasmota', topic: 'tasmota/steckdose1' });
  const last = dev.calls.at(-1);
  assert.strictEqual(last.method, 'POST');
  assert.ok(!last.path.includes(pw), 'Passwort nie in der URL');
  const body = new URLSearchParams(last.body);
  assert.strictEqual(body.get('cmnd'), 'Backlog Topic steckdose1; FullTopic tasmota/%topic%/%prefix%/');
  assert.strictEqual(body.get('user'), 'admin');
});

test('Korrigieren: Shelly Gen2+ (Präfix shellies/<konto>, Digest), Gen1 nur mit shellies/<konto>/#, Grenzen', async () => {
  const gen2 = fakeDevice((o) => {
    if (o.path === '/shelly') return { status: 200, json: { gen: 2, id: 'shellyplus1-aabbcc' } };
    if (o.path === '/rpc') {
      if (!o.headers.Authorization) return { status: 401, headers: { 'www-authenticate': 'Digest qop="auth", realm="shellyplus1-aabbcc", nonce="1700000000", algorithm=SHA-256' } };
      return { status: 200, json: { id: 1, result: { restart_required: true } } };
    }
    return { status: 404 };
  });
  const acl = [{ access: 'readwrite', topic: 'devices/flur/#' }, { access: 'readwrite', topic: 'shellies/flur/#' }];
  const r = await fix.fixDevice({ ip: '10.0.0.7', user: 'flur', acl, password: 'pw', request: gen2.request });
  assert.deepStrictEqual(r, { ok: true, family: 'shelly2', topic: 'shellies/flur' });
  const set = gen2.calls.find((c) => c.path === '/rpc' && c.headers.Authorization && JSON.parse(c.body).method === 'MQTT.SetConfig');
  assert.deepStrictEqual(JSON.parse(set.body).params, { config: { topic_prefix: 'shellies/flur' } });
  assert.match(set.headers.Authorization, /^Digest username="admin", realm="shellyplus1-aabbcc".*algorithm=SHA-256/);

  const gen1 = fakeDevice((o) => (o.path === '/shelly' ? { status: 200, json: { type: 'SHSW-1' } } : { status: 200, json: {} }));
  await assert.rejects(fix.fixDevice({ ip: '192.168.1.9', user: 'flur', acl: [{ access: 'readwrite', topic: 'devices/flur/#' }], request: gen1.request }), (e) => e.code === 'unsupported_topic');
  const ok1 = await fix.fixDevice({ ip: '192.168.1.9', user: 'flur', acl, request: gen1.request });
  assert.strictEqual(ok1.topic, 'shellies/flur');
  assert.strictEqual(new URLSearchParams(gen1.calls.find((c) => c.path === '/settings').body).get('mqtt_id'), 'flur');

  await assert.rejects(fix.fixDevice({ ip: '8.8.8.8', user: 'flur', acl, request: gen1.request }), (e) => e.code === 'bad_request', 'nur privates LAN');
  const other = fakeDevice(() => ({ status: 404, text: '' }));
  await assert.rejects(fix.fixDevice({ ip: '192.168.1.9', user: 'flur', acl, request: other.request }), (e) => e.code === 'unsupported');
});

test('fixAccount: Ziel ist die Adresse der Sitzung des Kontos; nicht verbunden → not_connected', async () => {
  const { m, log, done } = await topicManager([{ user: 'steckdose1', hash: 'x', acl: TASMOTA_ACL }]);
  try {
    const seen = [];
    const fixer = { fixDevice: async (o) => { seen.push(o); return { ok: true, family: 'tasmota', topic: 'tasmota/steckdose1' }; } };
    await assert.rejects(m.fixAccount('steckdose1', { fixer }), (e) => e.code === 'not_connected');
    await assert.rejects(m.fixAccount('fremd', { fixer }), (e) => e.code === 'not_found');
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'steckdose1').");
    const r = await m.fixAccount('steckdose1', { password: 'pw', fixer });
    assert.strictEqual(r.family, 'tasmota');
    assert.deepStrictEqual(seen[0], { ip: '192.168.1.50', user: 'steckdose1', acl: TASMOTA_ACL, password: 'pw', httpUser: null });
  } finally { await done(); }
});

test('POST /api/mqtt/fix: Fehlercodes, Passwort nie in der Antwort', async () => {
  const calls = [];
  const mqtt = {
    available: () => true,
    fixAccount: async (user, o) => {
      calls.push([user, o]);
      if (user === 'weg') throw Object.assign(new Error('x'), { code: 'not_connected' });
      if (!o.password) throw Object.assign(new Error('x'), { code: 'auth_required' });
      return { ok: true, family: 'tasmota', topic: 'tasmota/steckdose1' };
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', createMqttRouter({ getMqtt: () => mqtt }));
  const off = express();
  off.use(express.json());
  off.use('/api', createMqttRouter({ getMqtt: () => null }));
  const servers = [];
  const listen = (a) => new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => { servers.push(s); r(s.address().port); }); });
  const post = (port, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/api/mqtt/fix', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) }));
    });
    req.on('error', reject);
    req.end(data);
  });
  try {
    const port = await listen(app);
    assert.deepStrictEqual(await post(port, { user: 'steckdose1', password: 'geheim' }), { status: 200, body: { ok: true, family: 'tasmota', topic: 'tasmota/steckdose1' } });
    assert.deepStrictEqual(await post(port, { user: 'steckdose1' }), { status: 401, body: { error: 'auth_required' } });
    assert.deepStrictEqual(await post(port, { user: 'weg' }), { status: 409, body: { error: 'not_connected' } });
    assert.deepStrictEqual(await post(port, { user: 5 }), { status: 400, body: { error: 'bad_request' } });
    assert.deepStrictEqual(await post(await listen(off), { user: 'x' }), { status: 503, body: { error: 'mqtt_unavailable' } });
  } finally { for (const s of servers) s.close(); }
});

test('gc.lan.neighbors: nur mit http.lan, nur erlaubte LAN-Adressen, vollständige Einträge', async () => {
  const arp = [
    'IP address       HW type     Flags       HW address            Mask     Device',
    '192.168.1.50     0x1         0x2         aa:bb:cc:dd:ee:01     *        eth0',
    '192.168.1.51     0x1         0x0         00:00:00:00:00:00     *        eth0',
    '10.8.0.2         0x1         0x2         aa:bb:cc:dd:ee:02     *        wg0',
    '192.168.1.60     0x1         0x2         AA:BB:CC:DD:EE:03     *        eth0',
  ].join('\n');
  const guard = makeLanGuard({ getSubnets: () => ['192.168.1.0/24'] });
  const p = new PluginNet({ pluginId: 'gatecontrol-smarthome', caps: () => ({ http: { lan: true } }), guard, toChild: () => {}, readArp: () => arp });
  assert.deepStrictEqual(await p.apis()['lan.neighbors']({}), { neighbors: [{ ip: '192.168.1.50', mac: 'aa:bb:cc:dd:ee:01' }, { ip: '192.168.1.60', mac: 'aa:bb:cc:dd:ee:03' }] });
  const none = new PluginNet({ pluginId: 'x', caps: () => ({}), guard, toChild: () => {}, readArp: () => arp });
  await assert.rejects(none.apis()['lan.neighbors']({}), (e) => e.code === 'denied');
  assert.ok(NET_APIS.includes('lan.neighbors'), 'auch über den Gateway-Socket (isolierter Edge-Container)');
});
