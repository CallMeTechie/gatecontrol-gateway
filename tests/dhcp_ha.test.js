'use strict';
// Ausfallschutz der DHCP-Rolle (Schritt 4, docs/dhcp.md „Mit zwei oder mehr Gateways“): Prüfung von
// features.dhcp.ha, Kea-Konfiguration mit HA-Hook, Zertifikate, Zustände, Wächter mit Partnern, Neustart bei
// neuer HA-Form, Übergang aus Schritt 3, Selbsttest-Baustein dhcpHa. Der echte Kea läuft in
// tests/live/dhcp-ha-live.js.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const HA = require('../src/dhcp/ha');
const C = require('../src/dhcp/config');
const { DhcpSupervisor, parseWant } = require('../src/dhcp/supervisor');
const { DhcpManager } = require('../src/dhcp/manager');
const P = require('../src/platform/probes');
const { makeSelfSigned } = require('../src/cache/selfsigned');

const A = '198.51.100.20';
const B = '198.51.100.21';
const CC = '198.51.100.22';
const LAN = { iface: 'eth0', lanIp: A, cidr: '198.51.100.0/24' };
const NET = { iface: 'eth0', lanIp: A, cidr: '198.51.100.0/24', mac: '02:00:00:00:00:20', bcast: '198.51.100.255', router: '198.51.100.1' };
const certA = makeSelfSigned({ altNames: [{ ip: A }], clientAuth: true });
const certB = makeSelfSigned({ altNames: [{ ip: B }], clientAuth: true });
const certC = makeSelfSigned({ altNames: [{ ip: CC }], clientAuth: true });

const peers = (o = {}) => [
  { name: 'gw-1', ip: A, role: 'primary', cert: 'a' in o ? o.a : certA.cert },
  { name: 'gw-2', ip: B, role: 'standby', cert: 'b' in o ? o.b : certB.cert },
  ...(o.noBackup ? [] : [{ name: 'gw-3', ip: CC, role: 'backup', cert: 'c' in o ? o.c : certC.cert }]),
];
const BASE = {
  mode: 'on', gen: 3, subnet: '198.51.100.0/24', router: '198.51.100.1', self: A,
  range: { start: '198.51.100.10', end: '198.51.100.30' }, dns: { mode: 'router' }, reservations: [],
};
const hostIn = (ip) => /^198\.51\.100\.(\d+)$/.test(ip) && Number(ip.split('.')[3]) > 0 && Number(ip.split('.')[3]) < 255;

describe('features.dhcp.ha prüfen (ha.js normalizeHa)', () => {
  it('vollständig: Rolle, Name, Port, Partner mit Fingerabdruck, nicht pending', () => {
    const h = HA.normalizeHa({ role: 'primary', port: 8647, peers: peers() }, { self: A, hostIn });
    assert.equal(h.problem, null);
    assert.deepEqual([h.role, h.name, h.port, h.pending], ['primary', 'gw-1', 8647, false]);
    assert.equal(h.peers[1].sha256, certB.sha256);
  });
  it('ein Zertifikat fehlt oder der Server sagt pending → pending', () => {
    assert.equal(HA.normalizeHa({ role: 'standby', peers: peers({ a: null }) }, { self: B, hostIn }).pending, true);
    assert.equal(HA.normalizeHa({ role: 'primary', pending: true, peers: peers() }, { self: A, hostIn }).pending, true);
  });
  it('abgelehnt: zwei primary, kein standby, falsche eigene Adresse, kaputtes Zertifikat, doppelte Adresse, zu viele', () => {
    const bad = (raw, self = A) => HA.normalizeHa(raw, { self, hostIn }).problem;
    assert.equal(bad({ role: 'primary', peers: [peers()[0], { ...peers()[1], role: 'primary' }] }), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: [peers()[0], { ...peers()[2] }] }), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: peers() }, B), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: peers({ b: 'kein Zertifikat' }) }), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: [peers()[0], { ...peers()[1], ip: A }] }), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: [...peers(), { name: 'gw-4', ip: '198.51.100.23', role: 'backup', cert: null }] }), 'bad_ha');
    assert.equal(bad({ role: 'chef', peers: peers() }), 'bad_ha');
    assert.equal(bad({ role: 'primary', peers: [peers()[0], { ...peers()[1], ip: '192.0.2.9' }] }), 'bad_ha', 'Partner außerhalb des Heimnetzes');
  });
  it('Port außerhalb 1024 … 65535 → Standard 8647', () => {
    assert.equal(HA.normalizeHa({ role: 'primary', port: 80, peers: peers() }, { self: A, hostIn }).port, HA.PORT_DEFAULT);
  });
});

describe('Kea-Konfiguration mit Ausfallschutz (config.js + ha.js)', () => {
  const files = { hooksDir: '/usr/lib/kea/hooks', certFile: '/gc-dhcp/ha/cert.pem', keyFile: '/gc-dhcp/ha/key.pem', caFile: '/gc-dhcp/ha/peers.pem', socketName: '/run/kea/ctl/kea4.sock' };

  it('Pools ohne die Adressen ALLER Partner; Reservierung auf einer Partner-Adresse fällt weg', () => {
    const cfg = C.normalizeDhcp({ ...BASE, reservations: [{ mac: '02:00:00:00:00:51', ip: B, name: 'falsch' }, { mac: '02:00:00:00:00:52', ip: '198.51.100.40' }], ha: { role: 'primary', peers: peers() } });
    assert.equal(cfg.problem, null);
    assert.deepEqual(cfg.pools, [['198.51.100.10', '198.51.100.19'], ['198.51.100.23', '198.51.100.30']]);
    assert.deepEqual(cfg.reservations.map((r) => r.ip), ['198.51.100.40']);
    assert.equal(cfg.dropped, 1);
    // auf dem standby die gleichen Pools
    const s = C.normalizeDhcp({ ...BASE, self: B, ha: { role: 'standby', peers: peers() } });
    assert.deepEqual(s.pools, cfg.pools);
  });

  it('ungültiges ha → aus (bad_ha), nie ein halber Ausfallschutz', () => {
    assert.deepEqual([C.normalizeDhcp({ ...BASE, ha: { role: 'primary', peers: [] } }).mode, C.normalizeDhcp({ ...BASE, ha: { role: 'primary', peers: [] } }).problem], ['off', 'bad_ha']);
  });

  it('HA-Hook: hot-standby, sofort übernehmen (max-unacked-clients 0, 30 s), gegenseitiges TLS, nur Abgleichs-Befehle', () => {
    const cfg = C.normalizeDhcp({ ...BASE, ha: { role: 'primary', peers: peers() } });
    const k = C.buildKea(cfg, { iface: 'eth0', leaseFile: '/gc-dhcp/leases/kea-leases4.csv', ha: files }).Dhcp4;
    assert.equal(k['multi-threading']['enable-multi-threading'], true);
    assert.deepEqual(k['control-socket'], { 'socket-type': 'unix', 'socket-name': files.socketName });
    assert.deepEqual(k['hooks-libraries'].map((x) => x.library), ['/usr/lib/kea/hooks/libdhcp_lease_cmds.so', '/usr/lib/kea/hooks/libdhcp_ha.so']);
    const h = k['hooks-libraries'][1].parameters['high-availability'][0];
    assert.equal(h.mode, 'hot-standby');
    assert.equal(h['this-server-name'], 'gw-1');
    assert.equal(h['max-unacked-clients'], 0);
    assert.equal(h['max-response-delay'], 30_000);
    assert.equal(h['require-client-certs'], true);
    assert.equal(h['restrict-commands'], true);
    assert.deepEqual([h['trust-anchor'], h['cert-file'], h['key-file']], [files.caFile, files.certFile, files.keyFile]);
    assert.equal(h['multi-threading']['http-dedicated-listener'], true);
    assert.deepEqual(h.peers.map((p) => [p.name, p.url, p.role, p['auto-failover']]), [
      ['gw-1', `https://${A}:8647/`, 'primary', true], ['gw-2', `https://${B}:8647/`, 'standby', true], ['gw-3', `https://${CC}:8647/`, 'backup', false],
    ]);
    assert.ok(!JSON.stringify(k).includes('PRIVATE'), 'keine Schlüssel in der Konfiguration, nur Pfade');
    assert.equal(k.subnet4[0].pools.length, 2);
  });

  it('ohne ha bzw. pending: genau die Konfiguration aus Schritt 3 (kein Hook, kein Multi-Threading)', () => {
    const plain = C.buildKea(C.normalizeDhcp(BASE), { iface: 'eth0', leaseFile: '/gc-dhcp/leases/kea-leases4.csv' }).Dhcp4;
    assert.equal(plain['hooks-libraries'], undefined);
    assert.deepEqual(plain['multi-threading'], { 'enable-multi-threading': false });
    const pend = C.normalizeDhcp({ ...BASE, ha: { role: 'primary', peers: peers({ b: null }) } });
    const k = C.buildKea(pend, { iface: 'eth0', leaseFile: '/gc-dhcp/leases/kea-leases4.csv', ha: files }).Dhcp4;
    assert.equal(k['hooks-libraries'], undefined);
    assert.equal(k['lease-database'].name, plain['lease-database'].name, 'gleiche Lease-Datei: der primary behält die Leases aus Schritt 3');
  });

  it('partnersOf: wer beim Start antworten darf und wem der Herzschlag gilt', () => {
    const h = (role, self) => HA.normalizeHa({ role, peers: peers() }, { self, hostIn });
    assert.deepEqual(HA.partnersOf(h('primary', A)).start, [B]);
    assert.deepEqual(HA.partnersOf(h('standby', B)).start, [A]);
    assert.deepEqual(HA.partnersOf(h('backup', CC)).start.sort(), [A, B]);
    assert.deepEqual(HA.partnersOf(h('primary', A)).known.sort(), [B, CC]);
    assert.deepEqual(HA.partnersOf(h('backup', CC)).heartbeat.map((p) => p.role), ['primary', 'standby']);
    assert.deepEqual(HA.partnersOf(null), { start: [], known: [], heartbeat: [] });
  });

  it('shapeKey: neu bei anderer Rolle oder anderem Zertifikat; pending = plain', () => {
    const k1 = HA.shapeKey(HA.normalizeHa({ role: 'primary', peers: peers() }, { self: A, hostIn }));
    const other = makeSelfSigned({ altNames: [{ ip: B }], clientAuth: true });
    const k2 = HA.shapeKey(HA.normalizeHa({ role: 'primary', peers: peers({ b: other.cert }) }, { self: A, hostIn }));
    assert.notEqual(k1, k2);
    assert.equal(HA.shapeKey(HA.normalizeHa({ role: 'primary', peers: peers({ b: null }) }, { self: A, hostIn })), 'plain');
    assert.match(k1, /^[0-9a-f]{16}$/);
  });

  it('findHooksDir: erster Ordner mit beiden Bibliotheken', () => {
    const have = new Set(['/usr/lib/x86_64-linux-gnu/kea/hooks/libdhcp_ha.so', '/usr/lib/x86_64-linux-gnu/kea/hooks/libdhcp_lease_cmds.so', '/usr/lib/kea/hooks/libdhcp_ha.so']);
    assert.equal(HA.findHooksDir((f) => have.has(f)), '/usr/lib/x86_64-linux-gnu/kea/hooks');
    assert.equal(HA.findHooksDir(() => false), null);
  });
});

describe('Zertifikate für den Abgleich (ha.js)', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ha-cert-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('erzeugt einmal: Schlüssel 0600, IP im Zertifikat, Client und Server; danach wiederverwendet', () => {
    const a = HA.ensureCert(dir, A, { name: 'gw-1' });
    assert.equal(a.created, true);
    const f = HA.haFiles(dir);
    assert.equal(fs.statSync(f.keyFile).mode & 0o777, 0o600);
    const x = new crypto.X509Certificate(a.cert);
    assert.ok(x.subjectAltName.includes(`IP Address:${A}`));
    assert.ok(x.keyUsage.includes('1.3.6.1.5.5.7.3.2') && x.keyUsage.includes('1.3.6.1.5.5.7.3.1'));
    const b = HA.ensureCert(dir, A, { name: 'gw-1' });
    assert.deepEqual([b.created, b.sha256], [false, a.sha256]);
  });

  it('neue LAN-Adresse → neues Zertifikat', () => {
    const a = HA.ensureCert(dir, A);
    const b = HA.ensureCert(dir, B);
    assert.equal(b.created, true);
    assert.notEqual(a.sha256, b.sha256);
  });

  it('Vertrauensliste: Partner und das eigene, ohne Doppelte, 0600', () => {
    const sha = HA.writeBundle(dir, [{ cert: certB.cert }, { cert: certB.cert }, { cert: null }], certA.cert);
    const text = fs.readFileSync(HA.haFiles(dir).caFile, 'utf8');
    assert.equal((text.match(/BEGIN CERTIFICATE/g) || []).length, 2);
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(HA.haFiles(dir).caFile).mode & 0o777, 0o600);
  });

  it('parseCert: genau ein Zertifikat, kein Schlüssel', () => {
    assert.equal(HA.parseCert(certA.cert).sha256, certA.sha256);
    assert.equal(HA.parseCert(certA.cert + certB.cert), null);
    assert.equal(HA.parseCert(certA.key), null);
  });
});

describe('Zustand und Herzschlag (ha.js)', () => {
  // gekürzt aus einer echten Antwort von Kea 2.6 („status-get“)
  const real = { result: 0, arguments: { 'high-availability': [{ 'ha-mode': 'hot-standby', 'ha-servers': {
    local: { role: 'standby', scopes: ['gw-1'], 'server-name': 'gw-2', state: 'partner-down' },
    remote: { age: 16, 'communication-interrupted': true, 'in-touch': true, 'last-scopes': ['gw-1'], 'last-state': 'unavailable', role: 'primary', 'unacked-clients-left': 1 },
  } }] } };

  it('parseStatus: eigener Zustand, bedient Geräte, Partner', () => {
    const s = HA.parseStatus(real);
    assert.deepEqual([s.mode, s.role, s.state, s.scopes], ['hot-standby', 'standby', 'partner-down', 1]);
    assert.deepEqual(s.partner, { role: 'primary', state: 'unavailable', inTouch: true, interrupted: true, age: 16, unackedLeft: 1 });
    assert.equal(HA.parseStatus({ result: 0, arguments: {} }), null);
  });

  it('command: über einen Socket (nachgebaut)', async () => {
    const sock = new EventEmitter();
    sock.write = (d) => { assert.equal(JSON.parse(d).command, 'status-get'); setImmediate(() => { sock.emit('data', JSON.stringify(real)); sock.emit('end'); }); };
    sock.destroy = () => {};
    const p = HA.command('/run/kea/ctl/kea4.sock', 'status-get', { connect: () => { setImmediate(() => sock.emit('connect')); return sock; } });
    assert.equal((await p).result, 0);
  });

  it('heartbeat: Uhrzeit des Partners → Abweichung; TLS-Fehler = Partner da, Zertifikat passt nicht', async () => {
    const date = new Date(1_000_000 + 12_000).toUTCString();
    const fakeReq = (answer, err) => (opts, cb) => {
      assert.equal(opts.rejectUnauthorized, true);
      assert.equal(opts.cert, 'C');
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => setImmediate(() => {
        if (err) { req.emit('error', err); return; }
        const res = new EventEmitter();
        res.setEncoding = () => {};
        cb(res);
        res.emit('data', JSON.stringify([answer]));
        res.emit('end');
      });
      return req;
    };
    let r = await HA.heartbeat({ ip: B, port: 8647 }, { ca: 'CA', cert: 'C', key: 'K' }, { now: () => 1_000_000, request: fakeReq({ result: 0, arguments: { state: 'hot-standby', 'date-time': date } }) });
    assert.deepEqual([r.ok, r.state, r.skewS], [true, 'hot-standby', 12]);
    r = await HA.heartbeat({ ip: B, port: 8647 }, { ca: 'CA', cert: 'C', key: 'K' }, { request: fakeReq(null, Object.assign(new Error('certificate unknown'), { code: 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN' })) });
    assert.deepEqual([r.reachable, r.ok, r.error], [true, false, 'tls']);
    r = await HA.heartbeat({ ip: B, port: 8647 }, { ca: 'CA', cert: 'C', key: 'K' }, { request: fakeReq(null, Object.assign(new Error('x'), { code: 'EHOSTUNREACH' })) });
    assert.deepEqual([r.reachable, r.error], [false, 'unreachable']);
  });
});

// ─── Dienst dhcp ────────────────────────────────────────────────────────
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.signals = [];
  c.kill = (sig) => { c.signals.push(sig); if (sig === 'SIGTERM' || sig === 'SIGKILL') setImmediate(() => c.emit('exit', 0, sig)); };
  return c;
}

describe('Dienst dhcp mit Ausfallschutz (supervisor.js)', () => {
  let dir; let t; let guardRes; let children; let sup; let status; let beat;
  const haWant = (role, key = 'k1', pending = false) => ({ role, name: role === 'primary' ? 'gw-1' : (role === 'standby' ? 'gw-2' : 'gw-3'), port: 8647, pending, key,
    peers: [{ name: 'gw-1', ip: A, role: 'primary' }, { name: 'gw-2', ip: B, role: 'standby' }, { name: 'gw-3', ip: CC, role: 'backup' }] });
  const want = (mode, ha, gen = 1, lanIp = A) => fs.writeFileSync(path.join(dir, 'want.json'), JSON.stringify({ v: 1, mode, gen, net: { ...NET, lanIp }, ha }));
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const ev = () => state().events;
  const make = (lanIp = A) => new DhcpSupervisor({
    dir, runDir: path.join(dir, 'run'), now: () => t, ifaces: () => ({ eth0: [{ family: 'IPv4', address: lanIp }] }),
    spawnKea: () => { const c = fakeChild(); children.push(c); return c; },
    checkConfig: async () => ({ ok: true }), guardCheck: async () => guardRes, recheckMs: 1000, watchMs: 600_000, startGraceMs: 1000,
    haStatus: async () => status, haHeartbeat: async () => beat, haStatusMs: 0, haBeatMs: 0, splitWatchMs: 1000,
  });
  const sock = () => fs.writeFileSync(path.join(dir, 'kea-dhcp4.json'), JSON.stringify({ Dhcp4: { 'control-socket': { 'socket-type': 'unix', 'socket-name': path.join(dir, 'run', 'ctl', 'kea4.sock') } } }));
  const files = () => {
    const f = HA.haFiles(dir);
    fs.mkdirSync(f.dir, { recursive: true });
    fs.writeFileSync(f.caFile, certB.cert); fs.writeFileSync(f.certFile, certA.cert); fs.writeFileSync(f.keyFile, certA.key);
  };
  const run = async () => { await sup.tick(); t += 1500; await sup.tick(); };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-ha-sup-'));
    t = 1_000_000; guardRes = { ok: true, servers: [], count: 0 }; children = [];
    status = null; beat = { reachable: true, ok: true, error: null, state: 'hot-standby', skewS: 0.4, rttMs: 3 };
    sock(); files();
    sup = make();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('parseWant liest ha; unvollständiges ha → null', () => {
    const w = parseWant({ v: 1, mode: 'on', gen: 1, net: NET, ha: haWant('standby') });
    assert.deepEqual([w.ha.role, w.ha.name, w.ha.peers.length, w.ha.key], ['standby', 'gw-2', 3, 'k1']);
    assert.equal(parseWant({ v: 1, mode: 'on', gen: 1, net: NET, ha: { ...haWant('standby'), name: 'gw-9' } }).ha, null);
  });

  it('standby: der primary antwortet beim Start → erwartet, Kea startet; Steuer-Socket-Ordner 0750', async () => {
    sup = make(B);
    want('on', haWant('standby'), 1, B);
    guardRes = { ok: true, servers: [{ ip: A, router: false }], count: 1 };
    await run();
    assert.equal(children.length, 1);
    assert.equal(state().state, 'running');
    assert.equal(state().foreign.seen, false);
    assert.equal(fs.statSync(path.join(dir, 'run', 'ctl')).mode & 0o777, 0o750);
  });

  it('Start: Antwort eines backup oder eines Fremden → fremd, Kea startet nicht', async () => {
    want('on', haWant('primary'));
    guardRes = { ok: true, servers: [{ ip: CC, router: false }], count: 1 };
    await run();
    assert.equal(children.length, 0);
    assert.equal(state().state, 'waiting_foreign');
  });

  it('standby mit pending vergibt nie allein (mode on → wie vorbereitet)', async () => {
    sup = make(B);
    want('on', haWant('standby', 'plain', true), 1, B);
    await run();
    assert.equal(children.length, 0);
    assert.equal(state().state, 'prepared');
  });

  it('HA-Zustand: Wechsel als Ereignis ha_state, Abgleich-Zeitpunkt, Telemetrie mit Partner und Herzschlag', async () => {
    want('on', haWant('primary'));
    status = { mode: 'hot-standby', role: 'primary', state: 'waiting', scopes: 0, partner: null };
    await run();
    t += 1000; status = { ...status, state: 'syncing' }; await sup.tick();
    t += 1000; status = { ...status, state: 'ready' }; await sup.tick();
    t += 1000; status = { ...status, state: 'hot-standby', scopes: 1, partner: { role: 'standby', state: 'hot-standby', inTouch: true, interrupted: false, age: 2, unackedLeft: 0 } }; await sup.tick();
    const states = ev().filter((e) => e.kind === 'ha_state').map((e) => e.state);
    assert.deepEqual(states, ['waiting', 'syncing', 'ready', 'hot-standby']);
    const h = state().ha;
    assert.deepEqual([h.role, h.state, h.serving, h.active], ['primary', 'hot-standby', true, true]);
    assert.ok(h.syncAt > 0);
    assert.equal(h.partner.state, 'hot-standby');
    assert.deepEqual([h.beat.ok, h.beat.skewS, h.beat.peer], [true, 0.4, 'gw-2']);
  });

  it('Übernahme und Rückkehr: partner-down → hot-standby (prev partner-down)', async () => {
    sup = make(B);
    want('on', haWant('standby'), 1, B);
    status = { mode: 'hot-standby', role: 'standby', state: 'hot-standby', scopes: 0, partner: null };
    await run();
    t += 1000; status = { ...status, state: 'partner-down', scopes: 1 }; await sup.tick();
    t += 1000; status = { ...status, state: 'hot-standby', scopes: 0 }; await sup.tick();
    const x = ev().filter((e) => e.kind === 'ha_state');
    assert.deepEqual(x.map((e) => [e.state, e.prev]), [['hot-standby', null], ['partner-down', 'hot-standby'], ['hot-standby', 'partner-down']]);
  });

  it('partner-down und der Partner antwortet trotzdem → ha_split (beide vergeben); weg → Entwarnung', async () => {
    sup = make(B);
    want('on', haWant('standby'), 1, B);
    status = { mode: 'hot-standby', role: 'standby', state: 'partner-down', scopes: 1, partner: null };
    guardRes = { ok: true, servers: [{ ip: A, router: false }], count: 1 };
    await run();
    t += 2000; await sup.tick();
    assert.ok(ev().some((e) => e.kind === 'ha_split'));
    assert.equal(state().foreign.alarm, false, 'der Partner ist kein fremder Server');
    guardRes = { ok: true, servers: [], count: 0 };
    t += 2000; await sup.tick();
    assert.ok(ev().some((e) => e.kind === 'ha_split_clear'));
  });

  it('Störungen: Zertifikat abgelehnt → ha_trouble tls; Uhrzeit ≥ 30 s → clock; wieder gut → ha_ok; terminated', async () => {
    want('on', haWant('primary'));
    status = { mode: 'hot-standby', role: 'primary', state: 'hot-standby', scopes: 1, partner: null };
    beat = { reachable: true, ok: false, error: 'tls' };
    await run();
    assert.ok(ev().some((e) => e.kind === 'ha_trouble' && e.reason === 'tls'));
    beat = { reachable: true, ok: true, error: null, state: 'hot-standby', skewS: 45 };
    t += 1000; await sup.tick();
    assert.ok(ev().some((e) => e.kind === 'ha_trouble' && e.reason === 'clock'));
    beat = { reachable: true, ok: true, error: null, state: 'hot-standby', skewS: 0.2 };
    t += 1000; await sup.tick();
    assert.ok(ev().some((e) => e.kind === 'ha_ok'));
    status = { ...status, state: 'terminated' };
    t += 1000; await sup.tick();
    assert.ok(ev().some((e) => e.kind === 'ha_trouble' && e.reason === 'terminated'));
  });

  it('neue HA-Form → Kea neu gestartet (erst nach dem Wächter); neuer Stand gleicher Form → SIGHUP', async () => {
    want('on', haWant('primary', 'k1'));
    await run();
    assert.equal(children.length, 1);
    want('on', haWant('primary', 'k1'), 2);
    t += 1000; await sup.tick();
    assert.deepEqual(children[0].signals, ['SIGHUP']);
    want('on', haWant('primary', 'k2'), 3);
    t += 1000; await sup.tick();
    assert.ok(children[0].signals.includes('SIGTERM'));
    assert.ok(ev().some((e) => e.kind === 'reconfigured' && e.restart === true));
    t += 2000; await run();
    assert.equal(children.length, 2, 'mit der neuen Form gestartet');
  });

  it('Übergang aus Schritt 3: ohne ha läuft, mit ha (fertig) → ein Neustart, Lease-Datei unverändert', async () => {
    want('on', undefined);
    await run();
    fs.mkdirSync(path.join(dir, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'leases', 'kea-leases4.csv'), 'address,hwaddr\n198.51.100.12,02:00:00:00:00:12\n');
    want('on', haWant('primary', 'k1'), 2);
    t += 1000; await sup.tick();
    t += 2000; await run();
    assert.equal(children.length, 2);
    assert.ok(fs.readFileSync(path.join(dir, 'leases', 'kea-leases4.csv'), 'utf8').includes('198.51.100.12'));
  });
});

// ─── Gateway-Seite ──────────────────────────────────────────────────────
describe('Ausfallschutz im Gateway (manager.js)', () => {
  let dir; let stateDir; let posts; let mgr; let t; let hooks;
  const make = (lan = LAN) => new DhcpManager({
    reporter: { post: async (p, body) => { posts.push({ p, body }); return { ok: true, status: 200 }; } },
    stateDir, dir, lan: () => lan, homeRouter: () => '198.51.100.1', macOf: () => '02:00:00:00:00:20',
    addressCheck: async () => ({ ok: true, mode: 'static', evidence: ['permanent'] }), now: () => t, hooksDir: () => hooks, keaSocket: '/run/kea/ctl/kea4.sock',
  });
  const want = () => JSON.parse(fs.readFileSync(path.join(dir, 'want.json'), 'utf8'));
  const kea = () => JSON.parse(fs.readFileSync(path.join(dir, 'kea-dhcp4.json'), 'utf8')).Dhcp4;
  const myCert = () => fs.readFileSync(HA.haFiles(dir).certFile, 'utf8');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-ha-mgr-'));
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-ha-st-'));
    posts = []; t = 5_000_000; hooks = '/usr/lib/kea/hooks';
    mgr = make();
  });
  afterEach(() => { mgr.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); });

  it('primary, Zertifikate noch unbekannt: vergibt weiter allein (ohne Hook), meldet sein Zertifikat – nie den Schlüssel', async () => {
    await mgr.apply({ ...BASE, ha: { role: 'primary', peers: peers({ a: null, b: null }) } });
    assert.equal(want().mode, 'on');
    assert.deepEqual([want().ha.pending, want().ha.key], [true, 'plain']);
    assert.equal(kea()['hooks-libraries'], undefined);
    await mgr.tick();
    const sent = posts.find((x) => x.body.ha);
    assert.ok(sent && sent.body.ha.cert.includes('BEGIN CERTIFICATE'));
    assert.ok(!JSON.stringify(posts).includes('PRIVATE KEY'));
    assert.equal(mgr.telemetry().ha.why, 'cert_unknown');
    // bestätigt → nicht noch einmal
    const n = posts.filter((x) => x.body.ha).length;
    await mgr.tick();
    assert.equal(posts.filter((x) => x.body.ha).length, n);
  });

  it('standby pending → Wunsch prepare (Kea aus); fertig → on mit Hook, Vertrauensliste mit den Partnern', async () => {
    mgr = make({ ...LAN, lanIp: B });
    await mgr.apply({ ...BASE, self: B, ha: { role: 'standby', peers: peers({ b: null }) } });
    assert.equal(want().mode, 'prepare');
    const own = myCert();
    await mgr.apply({ ...BASE, self: B, gen: 4, ha: { role: 'standby', peers: peers({ b: own }) } });
    assert.equal(want().mode, 'on');
    assert.equal(want().ha.pending, false);
    assert.match(want().ha.key, /^[0-9a-f]{16}$/);
    const h = kea()['hooks-libraries'][1].parameters['high-availability'][0];
    assert.equal(h['this-server-name'], 'gw-2');
    const ca = fs.readFileSync(HA.haFiles(dir).caFile, 'utf8');
    assert.ok(ca.includes(certA.cert.trim()) && ca.includes(certC.cert.trim()));
    assert.equal(mgr.telemetry().ha.pending, false);
  });

  it('der Server kennt ein anderes eigenes Zertifikat → pending (cert_unknown); ohne Hook → no_hook', async () => {
    await mgr.apply({ ...BASE, ha: { role: 'primary', peers: peers() } });
    assert.equal(mgr.telemetry().ha.why, 'cert_unknown');
    hooks = null;
    await mgr.apply({ ...BASE, gen: 5, ha: { role: 'primary', peers: peers({ a: myCert() }) } });
    assert.equal(mgr.telemetry().ha.why, 'no_hook');
    assert.equal(kea()['hooks-libraries'], undefined, 'ohne Hook allein weiter');
  });

  it('Dienst dhcp noch alt (nach dem Update nicht neu erstellt) → pending service_update, primary vergibt allein weiter', async () => {
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ at: t, state: 'running', kea: { running: true } }));
    await mgr.apply({ ...BASE, ha: { role: 'primary', peers: peers({ a: null }) } });
    await mgr.apply({ ...BASE, gen: 5, ha: { role: 'primary', peers: peers({ a: myCert() }) } });
    assert.equal(mgr.telemetry().ha.why, 'service_update');
    assert.equal(kea()['hooks-libraries'], undefined);
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ at: t, state: 'running', kea: { running: true }, caps: ['ha'], hooks: true }));
    await mgr.apply({ ...BASE, gen: 6, ha: { role: 'primary', peers: peers({ a: myCert() }) } });
    assert.equal(mgr.telemetry().ha.pending, false);
    assert.equal(mgr.haInfo().service, 'ok');
  });

  it('Übergang aus Schritt 3: gleiche Lease-Datei, Ausfallschutz aus → wieder ohne ha', async () => {
    await mgr.apply(BASE);
    const leaseBefore = kea()['lease-database'].name;
    await mgr.apply({ ...BASE, ha: { role: 'primary', peers: peers({ a: null }) } });
    await mgr.apply({ ...BASE, gen: 6, ha: { role: 'primary', peers: peers({ a: myCert() }) } });
    assert.equal(kea()['lease-database'].name, leaseBefore);
    assert.ok(kea()['hooks-libraries']);
    await mgr.apply({ ...BASE, gen: 7 });
    assert.equal(want().ha, undefined);
    assert.equal(kea()['hooks-libraries'], undefined);
    assert.equal(mgr.telemetry().ha, null);
  });

  it('haInfo und Telemetrie aus dem Zustand des Dienstes (nie Adressen oder Zertifikate)', async () => {
    await mgr.apply({ ...BASE, ha: { role: 'primary', peers: peers({ a: null }) } });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ at: t, state: 'running', kea: { running: true }, ha: {
      active: true, port: 8647, state: 'hot-standby', serving: true, partner: { role: 'standby', state: 'hot-standby', inTouch: true }, beat: { reachable: true, ok: true, skewS: 0.3, at: t }, syncAt: t - 1000 } }));
    await mgr.tick();
    assert.deepEqual([mgr.haInfo().active, mgr.haInfo().beat.skewS], [true, 0.3]);
    const tel = mgr.telemetry().ha;
    assert.deepEqual([tel.role, tel.state, tel.serving, tel.partner.state, tel.beat.skewS], ['primary', 'hot-standby', true, 'hot-standby', 0.3]);
    assert.ok(!JSON.stringify(tel).includes('BEGIN'));
    assert.ok(!JSON.stringify(tel).includes('198.51.100'));
  });
});

// ─── Selbsttest-Baustein dhcpHa ─────────────────────────────────────────
describe('Selbsttest dhcpHa (platform/probes.js)', () => {
  const ctx = (keaOk = true, testOk = true) => ({
    calls: [], cleanups: [],
    async exec(bin, args) { this.calls.push([bin, ...args].join(' ')); if (args[0] === '-V') return { ok: keaOk, stdout: '2.6.5' }; return { ok: testOk, stdout: testOk ? '' : 'ERROR HA_CONFIGURATION_FAILED x', stderr: '' }; },
    check() {}, onCleanup(fn) { this.cleanups.push(fn); },
  });
  const env = (o = {}) => ({ lan: LAN, hooksDir: () => '/usr/lib/kea/hooks', tcpBind: async () => 'free', clockProbe: async () => ({ date: Date.now() }), ...o });

  it('alles da: Hook ladbar (kea-dhcp4 -t), Port frei, Uhrzeit ok; Wegwerf-Dateien werden aufgeräumt', async () => {
    const c = ctx();
    const r = await P.dhcpHa(c, env());
    assert.deepEqual([r.ok, r.hook, r.port, r.partner, r.clock], [true, true, 'free', 'none', 'ok']);
    assert.ok(c.calls.some((x) => /^kea-dhcp4 -t .*kea\.json$/.test(x)));
    assert.equal(c.cleanups.length, 1);
    c.cleanups[0]();
  });

  it('kein Hook / Hook nicht ladbar / Port belegt', async () => {
    assert.equal((await P.dhcpHa(ctx(), env({ hooksDir: () => null }))).reason, 'no_hook');
    const c = ctx(true, false);
    const r = await P.dhcpHa(c, env());
    assert.deepEqual([r.ok, r.reason, r.detail], [false, 'hook_broken', 'HA_CONFIGURATION_FAILED']);
    c.cleanups.forEach((f) => f());
    const c2 = ctx();
    assert.equal((await P.dhcpHa(c2, env({ tcpBind: async () => 'busy' }))).reason, 'port_busy');
    c2.cleanups.forEach((f) => f());
  });

  it('Ausfallschutz läuft: kein -t, Port gehört uns, Partner und Uhrzeit aus dem Herzschlag', async () => {
    const c = ctx();
    let r = await P.dhcpHa(c, env({ haInfo: () => ({ configured: true, active: true, port: 8647, beat: { ok: true, reachable: true, skewS: 0.5 } }) }));
    assert.deepEqual([r.ok, r.port, r.partner, r.clock, r.clockSource], [true, 'own', 'ok', 'ok', 'partner']);
    assert.ok(!c.calls.some((x) => x.includes(' -t ')));
    r = await P.dhcpHa(ctx(), env({ haInfo: () => ({ configured: true, active: true, beat: { ok: false, reachable: false, error: 'unreachable' } }) }));
    assert.deepEqual([r.ok, r.reason], [false, 'partner_unreachable']);
    r = await P.dhcpHa(ctx(), env({ haInfo: () => ({ configured: true, active: true, beat: { ok: false, reachable: true, error: 'tls' } }) }));
    assert.equal(r.reason, 'partner_tls');
  });

  it('Uhrzeit: Abweichung > 10 s → clock_skew; keine Zeitquelle → Hinweis clock_unknown', async () => {
    let c = ctx();
    let r = await P.dhcpHa(c, env({ clockProbe: async () => ({ date: Date.now() + 60_000 }) }));
    assert.deepEqual([r.ok, r.reason, r.clock], [false, 'clock_skew', 'skew']);
    c.cleanups.forEach((f) => f());
    c = ctx();
    r = await P.dhcpHa(c, env({ clockProbe: async () => ({ date: null }) }));
    assert.equal(r.ok, true);
    assert.ok(r.hints.includes('clock_unknown'));
    c.cleanups.forEach((f) => f());
  });

  it('Dienst dhcp zu alt bzw. ohne Hook → service_update / no_hook', async () => {
    assert.equal((await P.dhcpHa(ctx(), env({ haInfo: () => ({ service: 'update' }) }))).reason, 'service_update');
    assert.equal((await P.dhcpHa(ctx(), env({ haInfo: () => ({ service: 'no_hook' }) }))).reason, 'no_hook');
  });

  it('ohne LAN: no_lan', async () => {
    assert.equal((await P.dhcpHa(ctx(), env({ lan: null }))).reason, 'no_lan');
  });
});
