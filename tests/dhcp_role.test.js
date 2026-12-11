'use strict';
// DHCP-Rolle (docs/dhcp.md): feste Adresse, Wächter gegen fremde DHCP-Server, Dienst dhcp (Kea starten,
// stoppen, Absturz, Neuladen) und die Seite im Gateway (Einstellungen schreiben, nur mit fester Adresse,
// Berichte, Telemetrie). Alles nachgebaut; der echte Kea läuft in tests/live/dhcp-live.js.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const A = require('../src/platform/address');
const guard = require('../src/dhcp/guard');
const { DhcpSupervisor, parseWant, keaIds } = require('../src/dhcp/supervisor');
const { DhcpManager } = require('../src/dhcp/manager');
const P = require('../src/platform/probes');

const LAN = { iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24' };
const NET = { iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24', mac: '02:00:00:00:00:20', bcast: '198.51.100.255', router: '198.51.100.1' };

// ─── feste Adresse ─────────────────────────────────────────────────────
describe('feste Adresse (platform/address.js)', () => {
  const ipOut = (flags) => ({ ok: true, stdout: `2: eth0    inet 198.51.100.20/24 brd 198.51.100.255 scope global ${flags}eth0\\       valid_lft ${flags ? '85000sec' : 'forever'} preferred_lft forever` });
  const sys = (bound) => ({ udpPortBound: (p) => p === 68 && bound() });

  it('addrFlags liest dynamic und valid_lft', () => {
    assert.deepEqual(A.addrFlags(ipOut('dynamic ').stdout, '198.51.100.20'), { dynamic: true, lifetime: 85000 });
    assert.deepEqual(A.addrFlags(ipOut('').stdout, '198.51.100.20'), { dynamic: false, lifetime: 'forever' });
    assert.equal(A.addrFlags(ipOut('').stdout, '198.51.100.21'), null);
  });

  it('fest: forever und Port 68 frei → ok', async () => {
    const r = await A.addressMode({ exec: async () => ipOut(''), sys: sys(() => false), lan: LAN, recheckMs: 1 });
    assert.deepEqual([r.ok, r.mode, r.reason], [true, 'static', null]);
    assert.ok(r.evidence.includes('permanent'));
  });

  it('per DHCP: Flag dynamic bzw. endliche Gültigkeit', async () => {
    const r = await A.addressMode({ exec: async () => ipOut('dynamic '), sys: sys(() => false), lan: LAN, recheckMs: 1 });
    assert.deepEqual([r.ok, r.mode, r.reason], [false, 'dhcp', 'dhcp']);
  });

  it('DHCP-Client hält Port 68 (zweimal gelesen) → dhcp_client; nur kurz belegt (Wächter) → fest', async () => {
    let r = await A.addressMode({ exec: async () => ipOut(''), sys: sys(() => true), lan: LAN, recheckMs: 1 });
    assert.deepEqual([r.ok, r.mode], [false, 'dhcp_client']);
    assert.ok(r.evidence.includes('client_port'));
    let n = 0;
    r = await A.addressMode({ exec: async () => ipOut(''), sys: sys(() => (n++ === 0)), lan: LAN, recheckMs: 1 });
    assert.deepEqual([r.ok, r.mode], [true, 'static']);
  });

  it('nativ: Netzwerk-Konfiguration sagt DHCP', async () => {
    const files = { read: (f) => (f === '/etc/network/interfaces' ? 'auto eth0\niface eth0 inet dhcp\n' : (() => { throw new Error('ENOENT'); })()), list: () => [] };
    const r = await A.addressMode({ exec: async () => ipOut(''), sys: sys(() => false), lan: LAN, runtime: 'native', files, recheckMs: 1 });
    assert.deepEqual([r.ok, r.mode], [false, 'dhcp']);
    assert.ok(r.evidence.includes('config_dhcp'));
  });

  it('Parser: ifupdown, networkd, NetworkManager, dhcpcd', () => {
    assert.equal(A.ifupdown('iface eth0 inet static\n address 198.51.100.20/24', 'eth0'), 'static');
    assert.equal(A.ifupdown('iface eth0.10 inet dhcp\n', 'eth0.10'), 'dhcp');
    assert.equal(A.ifupdown('iface eth0x10 inet dhcp\n', 'eth0.10'), null, 'Punkt im Namen ist kein Platzhalter');
    assert.equal(A.networkd('[Match]\nName=eth0\n[Network]\nDHCP=ipv4\n', 'eth0'), 'dhcp');
    assert.equal(A.networkd('[Match]\nName=eth0\n[Network]\nAddress=198.51.100.20/24\n', 'eth0'), 'static');
    assert.equal(A.networkd('[Match]\nName=wlan0\n[Network]\nDHCP=yes\n', 'eth0'), null);
    assert.equal(A.nmKeyfile('[connection]\ninterface-name=eth0\n[ipv4]\nmethod=manual\naddress1=198.51.100.20/24\n[ipv6]\nmethod=auto\n', 'eth0'), 'static');
    assert.equal(A.nmKeyfile('[connection]\ninterface-name=eth0\n[ipv4]\nmethod=auto\n', 'eth0'), 'dhcp');
    assert.equal(A.dhcpcd('interface eth0\nstatic ip_address=198.51.100.20/24\n', 'eth0'), 'static');
  });

  it('ohne LAN: nicht prüfbar', async () => {
    const r = await A.addressMode({ exec: async () => ({ ok: false }), sys: sys(() => false), lan: null });
    assert.deepEqual([r.ok, r.reason], [null, 'no_lan']);
  });
});

// ─── Selbsttest: Port 67 vom eigenen Kea ───────────────────────────────
describe('Selbsttest dhcp mit laufender DHCP-Rolle', () => {
  it('eigener Kea hält Port 67 → ok, Hinweis own_kea, kein Binden', async () => {
    let bound = false;
    const ctx = { exec: async () => ({ ok: true, stdout: '2.6.5' }), check() {}, onCleanup() {} };
    const r = await P.dhcp(ctx, { sys: { udpPortBound: () => true, udpSocket: () => { bound = true; return null; } }, lan: LAN, ownDhcp: () => true });
    assert.deepEqual([r.ok, r.port67, r.hints], [true, 'own', ['own_kea']]);
    assert.equal(bound, false);
  });
});

// ─── Wächter ───────────────────────────────────────────────────────────
class FakeSock extends EventEmitter {
  constructor(opt) { super(); this.opt = opt; this.sent = []; this.closed = false; }
  bind() { setImmediate(() => (this.opt.bindErr ? this.emit('error', Object.assign(new Error('x'), { code: this.opt.bindErr })) : this.emit('listening'))); }
  setBroadcast() {}
  send(buf, port, addr, cb) {
    this.sent.push({ type: buf[242], addr });
    for (const r of this.opt.replies || []) {
      const b = Buffer.alloc(300);
      b[0] = 2; buf.copy(b, 4, 4, 8);
      b.writeUInt32BE(0x63825363, 236);
      Buffer.from([53, 1, 2, 54, 4, ...r.split('.').map(Number), 255]).copy(b, 240);
      setImmediate(() => this.emit('message', b, { address: r }));
    }
    cb(null);
  }
  close(cb) { this.closed = true; cb(); }
}

describe('Wächter gegen fremde DHCP-Server (dhcp/guard.js)', () => {
  const run = (opt, extra = {}) => {
    const s = new FakeSock(opt);
    return guard.check({ udpSocket: () => s, portBound: () => !!opt.portBound, net: NET, router: '198.51.100.1', waitMs: 10, roundGapMs: 5, ...extra }).then((r) => ({ r, s }));
  };
  it('niemand antwortet → geprüft, kein fremder Server; DISCOVER, INFORM, DISCOVER; Socket zu', async () => {
    const { r, s } = await run({});
    assert.deepEqual(r, { ok: true, servers: [], count: 0 });
    assert.deepEqual(s.sent.map((x) => x.type), [1, 8, 1]);
    assert.equal(s.sent[1].addr, '198.51.100.255');
    assert.ok(s.closed);
  });
  it('Heimrouter antwortet → als Router gekennzeichnet; eigene Antworten zählen nicht', async () => {
    const { r } = await run({ replies: ['198.51.100.1', '198.51.100.20', '198.51.100.77'] });
    assert.equal(r.count, 2);
    assert.deepEqual(r.servers, [{ ip: '198.51.100.1', router: true }, { ip: '198.51.100.77', router: false }]);
  });
  it('Port 68 belegt (DHCP-Client) bzw. kein Recht → nicht prüfbar', async () => {
    assert.equal((await run({ portBound: true })).r.reason, 'client_port_busy');
    assert.equal((await run({ bindErr: 'EADDRINUSE' })).r.reason, 'client_port_busy');
    assert.equal((await run({ bindErr: 'EACCES' })).r.reason, 'no_bind_permission');
    assert.equal((await guard.check({ net: null })).reason, 'no_lan');
  });
});

// ─── Dienst dhcp ───────────────────────────────────────────────────────
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.signals = [];
  c.kill = (sig) => { c.signals.push(sig); if (sig === 'SIGTERM' || sig === 'SIGKILL') setImmediate(() => c.emit('exit', 0, sig)); };
  return c;
}

describe('Dienst dhcp (dhcp/supervisor.js)', () => {
  let dir; let t; let guardRes; let children; let configOk; let sup;
  const want = (mode, gen = 1, net = NET) => fs.writeFileSync(path.join(dir, 'want.json'), JSON.stringify({ v: 1, mode, gen, net }));
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const kinds = () => state().events.map((e) => e.kind);
  const make = () => new DhcpSupervisor({
    dir, runDir: path.join(dir, 'run'), now: () => t, ifaces: () => ({ eth0: [{ family: 'IPv4', address: '198.51.100.20' }] }),
    spawnKea: () => { const c = fakeChild(); children.push(c); return c; },
    checkConfig: async () => ({ ok: configOk, detail: configOk ? null : 'DHCP4_PARSER_FAIL' }),
    guardCheck: async () => guardRes, recheckMs: 1000, watchMs: 60_000, startGraceMs: 1000,
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-sup-'));
    t = 1_000_000; guardRes = { ok: true, servers: [], count: 0 }; children = []; configOk = true;
    sup = make();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('ohne Wunsch: idle, kein Kea', async () => {
    await sup.tick();
    assert.equal(state().state, 'idle');
    assert.equal(children.length, 0);
  });

  it('prepare: Konfiguration geprüft, Wächter sieht den Heimrouter, Kea bleibt aus', async () => {
    want('prepare');
    guardRes = { ok: true, servers: [{ ip: '198.51.100.1', router: true }], count: 1 };
    await sup.tick();
    assert.deepEqual([state().state, state().reason, state().foreign.seen], ['prepared', 'foreign_seen', true]);
    assert.equal(children.length, 0);
    assert.ok(!kinds().includes('foreign'), 'beim Vorbereiten ist der Heimrouter erwartet');
  });

  it('on: fremder Server antwortet → wartet (kein Alarm); weg → Kea startet, nach der Schonfrist started', async () => {
    want('on');
    guardRes = { ok: true, servers: [{ ip: '198.51.100.1', router: true }], count: 1 };
    await sup.tick();
    assert.equal(state().state, 'waiting_foreign');
    assert.equal(children.length, 0);
    t += 500; await sup.tick();
    assert.equal(children.length, 0, 'nicht vor der nächsten Prüfung');
    guardRes = { ok: true, servers: [], count: 0 };
    t += 1000; await sup.tick();
    assert.equal(state().state, 'starting');
    assert.equal(children.length, 1);
    t += 1000; await sup.tick();
    assert.equal(state().state, 'running');
    assert.deepEqual(kinds(), ['started']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).startedOnce, true);
  });

  it('Absturz: failed mit Kea-Kennungen, Neustart erst nach Wartezeit; fremder Server → blocked_foreign mit Alarm', async () => {
    want('on');
    await sup.tick(); t += 1000; await sup.tick();
    children[0].stdout.emit('data', 'ERROR DHCP4_OPEN_SOCKET_FAIL on 198.51.100.20\n');
    children[0].emit('exit', 1, null);
    await sup.tick();
    assert.equal(state().state, 'failed');
    const f = state().events.find((e) => e.kind === 'failed');
    assert.equal(f.detail, 'DHCP4_OPEN_SOCKET_FAIL');
    t += 1000; await sup.tick();
    assert.equal(children.length, 1, 'Wartezeit nach dem Absturz');
    guardRes = { ok: true, servers: [{ ip: '198.51.100.77', router: false }], count: 1 };
    t += 5000; await sup.tick();
    assert.equal(state().state, 'blocked_foreign');
    assert.ok(kinds().includes('foreign'));
    assert.equal(children.length, 1);
    guardRes = { ok: true, servers: [], count: 0 };
    t += 1000; await sup.tick();
    assert.equal(children.length, 2);
    assert.ok(kinds().includes('foreign_clear'));
  });

  it('neuer Stand im Betrieb → SIGHUP und reconfigured; aus → SIGTERM, stopped, idle', async () => {
    want('on', 1);
    await sup.tick(); t += 1000; await sup.tick();
    want('on', 2);
    await sup.tick();
    assert.deepEqual(children[0].signals, ['SIGHUP']);
    assert.ok(kinds().includes('reconfigured'));
    want('off', 0, null);
    await sup.tick();
    assert.ok(children[0].signals.includes('SIGTERM'));
    assert.equal(state().state, 'idle');
    assert.ok(kinds().includes('stopped'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).startedOnce, false);
  });

  it('im Betrieb: fremder Server beim Wächterlauf → Alarm, Kea läuft weiter', async () => {
    want('on');
    await sup.tick(); t += 1000; await sup.tick();
    guardRes = { ok: true, servers: [{ ip: '198.51.100.77', router: false }], count: 1 };
    t += 61_000; await sup.tick();
    assert.equal(state().state, 'running');
    assert.equal(state().reason, 'foreign_seen');
    assert.equal(state().events.filter((e) => e.kind === 'foreign')[0].phase, 'running');
    assert.deepEqual(children[0].signals, []);
  });

  it('ungültige Konfiguration → invalid, kein Start; anderes Netz → no_lan; Port 68 belegt → guard_unavailable', async () => {
    configOk = false;
    want('on');
    await sup.tick();
    assert.deepEqual([state().state, state().detail], ['invalid', 'DHCP4_PARSER_FAIL']);
    configOk = true;
    want('on', 2, { ...NET, lanIp: '198.51.100.99' });
    await sup.tick();
    assert.equal(state().state, 'no_lan');
    want('on', 3);
    guardRes = { ok: false, reason: 'client_port_busy' };
    await sup.tick();
    assert.deepEqual([state().state, state().reason], ['guard_unavailable', 'client_port_busy']);
    assert.equal(children.length, 0);
  });

  it('stop(): Kea sauber beendet (Container stoppt)', async () => {
    want('on');
    await sup.tick(); t += 1000; await sup.tick();
    await sup.stop();
    assert.ok(children[0].signals.includes('SIGTERM'));
    assert.equal(state().reason, 'shutdown');
  });

  it('parseWant und keaIds', () => {
    assert.equal(parseWant({ v: 2, mode: 'on' }), null);
    assert.equal(parseWant({ v: 1, mode: 'on', net: { iface: 'eth0;x' } }).net.iface, null);
    assert.equal(keaIds('x 198.51.100.1 DHCP4_INIT_FAIL y 02:00:00:00:00:01'), 'DHCP4_INIT_FAIL');
  });
});

// ─── Gateway-Seite ─────────────────────────────────────────────────────
describe('DHCP-Rolle im Gateway (dhcp/manager.js)', () => {
  let dir; let stateDir; let posts; let addr; let mgr; let t;
  const F = {
    mode: 'prepare', gen: 4, subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20',
    range: { start: '198.51.100.100', end: '198.51.100.199' }, dns: { mode: 'self' }, reservations: [],
  };
  const make = () => new DhcpManager({
    reporter: { post: async (p, body) => { posts.push({ p, body }); return { ok: true, status: 200 }; } },
    stateDir, dir, lan: () => LAN, homeRouter: () => '198.51.100.1', macOf: () => '02:00:00:00:00:20',
    addressCheck: async () => addr, now: () => t,
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-mgr-'));
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-st-'));
    posts = []; addr = { ok: true, mode: 'static', evidence: ['permanent'] }; t = 5_000_000;
    mgr = make();
  });
  afterEach(() => { mgr.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); });

  it('ohne features.dhcp: schreibt nichts (standardmäßig aus)', async () => {
    await mgr.apply(undefined);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(mgr.telemetry().mode, 'off');
  });

  it('mit fester Adresse: Kea-Konfiguration und Wunsch geschrieben; Pi-Image bekommt das Start-Flag', async () => {
    await mgr.apply(F);
    assert.equal(mgr.problem, null);
    const w = JSON.parse(fs.readFileSync(path.join(dir, 'want.json'), 'utf8'));
    assert.deepEqual([w.v, w.mode, w.gen], [1, 'prepare', 4]);
    assert.deepEqual(w.net, { iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24', mac: '02:00:00:00:00:20', bcast: '198.51.100.255', router: '198.51.100.1' });
    const k = JSON.parse(fs.readFileSync(path.join(dir, 'kea-dhcp4.json'), 'utf8'));
    assert.equal(k.Dhcp4['lease-database'].name, path.join(dir, 'leases/kea-leases4.csv'));
    assert.ok(fs.existsSync(path.join(stateDir, 'dhcp-start')), 'Dienst fehlt noch → Bitte an den Host');
  });

  it('ohne feste Adresse: Rolle wird NICHT eingeschaltet (no_static, Ereignis refused)', async () => {
    addr = { ok: false, mode: 'dhcp_client', reason: 'dhcp_client', evidence: ['client_port'] };
    await mgr.apply(F);
    assert.equal(mgr.problem, 'no_static');
    assert.ok(!fs.existsSync(path.join(dir, 'want.json')));
    assert.ok(mgr.queue.some((e) => e.kind === 'refused' && e.problem === 'no_static'));
  });

  it('läuft schon: Adresse wird dynamisch → Kea bleibt, Warnung no_static', async () => {
    await mgr.apply({ ...F, mode: 'on' });
    addr = { ok: false, mode: 'dhcp', evidence: ['dynamic_flag'] };
    t += 6 * 60_000;
    await mgr.tick();
    assert.ok(mgr.queue.some((e) => e.kind === 'no_static') || posts.some((p) => p.body.events.some((e) => e.kind === 'no_static')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'want.json'), 'utf8')).mode, 'on');
  });

  it('Netz passt nicht (andere eigene Adresse) → nichts geschrieben, Problem net_changed', async () => {
    await mgr.apply({ ...F, self: '198.51.100.21' });
    assert.equal(mgr.problem, 'net_changed');
    assert.ok(!fs.existsSync(path.join(dir, 'want.json')));
  });

  it('Rückfall: features.dhcp fehlt wieder → want mode off (Kea stoppt)', async () => {
    await mgr.apply({ ...F, mode: 'on' });
    await mgr.apply(undefined);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'want.json'), 'utf8')).mode, 'off');
  });

  it('Dienst läuft: Ereignisse einmal übernommen und gemeldet, Leases mitgeschickt, Telemetrie', async () => {
    await mgr.apply({ ...F, mode: 'on' });
    const ev = [{ id: 'abc-1', kind: 'started', at: t, gen: 4 }];
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ v: 1, at: t, state: 'running', gen: 4, since: t, startedAt: t, startedOnce: true, foreign: { seen: false, count: 0, servers: [] }, kea: { version: '2.6.5', running: true }, events: ev }));
    fs.writeFileSync(path.join(dir, 'leases.json'), JSON.stringify({ v: 1, at: t, active: 1, sinceStart: 1, list: [{ ip: '198.51.100.100', mac: '02:00:00:00:00:77', hostname: null, expires: t + 1000, cltt: t }] }));
    await mgr.tick();
    await mgr.tick();
    const sent = posts.flatMap((p) => p.body.events).filter((e) => e.id === 'abc-1');
    assert.equal(sent.length, 1, 'jedes Ereignis einmal');
    assert.ok(posts.some((p) => p.p === '/api/v1/gateway/dhcp' && p.body.leases && p.body.leases.list[0].ip === '198.51.100.100'));
    const tel = mgr.telemetry();
    assert.deepEqual([tel.service, tel.state, tel.mode, tel.leases.active, tel.kea.running], ['ready', 'running', 'on', 1, true]);
    assert.equal(mgr.ownKea(), true);
    t += 60_000;
    await mgr.tick();
    assert.equal(mgr.telemetry().service, 'stale', 'Zustand älter als 30 s');
  });
});
