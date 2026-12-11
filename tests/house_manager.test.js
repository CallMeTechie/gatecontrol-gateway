'use strict';

// Haus-Failover (docs/house-failover.md): der Ablauf im Gateway gegen ein nachgebautes Netz – Einrichten, Rolle aus
// keepalived, Wegwechsel Heimrouter ↔ LTE (Regeln, NAT, Conntrack), Topf „Geräte“, Abräumen beim Ausschalten,
// beim Rollen- und Adresswechsel, nach einem Fehler mitten im Einrichten und nach einem Absturz (/state).
// Der echte Kernel: tests/live/house-live.js. Adressen nur aus RFC 5737.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HouseManager } = require('../src/house/house');
const N = require('../src/house/net');

const VIP = '198.51.100.10';
const VIPB = '198.51.100.11';
const DEV = '198.51.100.50';
const DEV2 = '198.51.100.51';
const HOUSE = { enabled: true, mode: 'on', gen: 1, vip: VIP, prefix: 24, vrid: 42, priority: 150, peers: ['198.51.100.21'], auth: 'Abc12345', router: '198.51.100.1', devices: [DEV], limitMb: 1, dayLimitMb: 0, rateKbit: 2048 };
const MB = 1024 * 1024;

/** Ein kleines nachgebautes Netz: Sprünge, Ketten-Inhalte, Regeln, Adressen, keepalived-Prozesse. */
function fakeNet({ failOn = null } = {}) {
  const net = { jumps: new Set(), chains: new Map(), rules: [], vip: false, vipB: false, forward: '0', pids: new Set(), nextPid: 4000, calls: [], lteBytes: { up: 0, down: 0 }, signals: [], runDir: null };
  const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' });
  const bad = (stderr) => ({ ok: false, stdout: '', stderr });
  net.io = {
    exec: async (bin, args) => {
      net.calls.push([bin, ...args]);
      if (failOn && failOn(bin, args)) return bad('simulated failure');
      if (bin === 'iptables') {
        const a = args.filter((x) => x !== '-w');
        const ti = a.indexOf('-t');
        const table = ti >= 0 ? a[ti + 1] : 'filter';
        const rest = ti >= 0 ? a.slice(0, ti).concat(a.slice(ti + 2)) : a;
        const [verb, chain] = rest;
        // gespeichert wird die Regel ohne „-A <Kette>“
        const key = `${table}/${chain}`;
        if (verb === '-C') return net.jumps.has(`${table}/${chain}/${rest.at(-1)}`) ? ok() : bad('No chain/target/match by that name');
        if (verb === '-I' && rest.includes('-j') && rest.at(-1).startsWith('GC_HOUSE') && ['FORWARD', 'OUTPUT', 'POSTROUTING'].includes(chain)) { net.jumps.add(`${table}/${chain}/${rest.at(-1)}`); return ok(); }
        if (verb === '-D' && ['FORWARD', 'OUTPUT', 'POSTROUTING'].includes(chain)) return net.jumps.delete(`${table}/${chain}/${rest.at(-1)}`) ? ok() : bad('Bad rule');
        if (verb === '-N') { if (net.chains.has(key)) return bad('Chain already exists.'); net.chains.set(key, []); return ok(); }
        if (verb === '-F') { if (net.chains.has(key)) net.chains.set(key, []); if (chain === 'GC_HOUSE_LTE') net.lteBytes = { up: 0, down: 0 }; return ok(); }
        if (verb === '-X') { net.chains.delete(key); return ok(); }
        if (verb === '-A' || verb === '-I') { (net.chains.get(key) || []).push(rest.slice(2).join(' ')); return ok(); }
        if (rest.includes('-L')) {
          const lines = ['Chain GC_HOUSE_LTE', '    pkts      bytes target     prot opt in     out     source               destination'];
          lines.push(`   1 ${net.lteBytes.up}            all  --  *      *       ${DEV}        0.0.0.0/0`);
          lines.push(`   1 ${net.lteBytes.down}            all  --  *      *       0.0.0.0/0            ${DEV}`);
          return ok(lines.join('\n'));
        }
        return ok();
      }
      if (bin === 'ip') {
        if (args.includes('addr') && args.includes('show')) return ok(`2: eth0    inet 198.51.100.20/24 scope global eth0${net.vip ? `\n2: eth0    inet ${VIP}/24 scope global secondary eth0` : ''}${net.vipB ? `\n2: eth0    inet ${VIPB}/24 scope global secondary eth0` : ''}`);
        if (args.includes('addr') && args.includes('del')) { if (args.includes(`${VIPB}/24`)) net.vipB = false; else net.vip = false; return ok(); }
        if (args.includes('rule') && args.includes('add')) { net.rules.push(Number(args.at(-1))); return ok(); }
        if (args.includes('rule') && args.includes('del')) {
          const i = net.rules.indexOf(Number(args.at(-1)));
          if (i < 0) return bad('RTNETLINK answers: No such file or directory');
          net.rules.splice(i, 1);
          return ok();
        }
        return ok();
      }
      if (bin === 'keepalived') {
        const pid = net.nextPid++;
        net.pids.add(pid);
        const dir = path.dirname(args[args.indexOf('-p') + 1]);
        fs.writeFileSync(path.join(dir, 'keepalived.pid'), String(pid));
        return ok();
      }
      return ok();
    },
  };
  net.proc = {
    alive: (pid) => net.pids.has(pid),
    signal: (pid, sig) => { net.signals.push(sig); if (sig === 'SIGTERM' || sig === 'SIGKILL') { net.pids.delete(pid); net.vip = false; net.vipB = false; } return true; },
  };
  net.sys = { readText: () => `${net.forward}\n`, writeText: (_f, t) => { net.forward = String(t).trim(); } };
  return net;
}

let tmp;
let clock;
function make(net, extra = {}) {
  const events = [];
  const excluded = [];
  let uplink = { applied: { router: '192.0.2.1', address: '192.0.2.254', prefix: 24, iface: 'eth0' }, failover: false };
  const m = new HouseManager({
    io: net.io, proc: net.proc, sys: net.sys,
    lan: () => ({ iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24' }),
    uplink: () => uplink,
    platform: () => ({ routing: { ok: true }, vip: { ok: true } }),
    emit: (e) => events.push(e),
    excludeAddresses: (l) => excluded.push(l),
    stateDir: path.join(tmp, 'state'),
    runDir: path.join(tmp, 'run'),
    now: () => clock,
    sleep: async () => { clock += 100; },
    ...extra,
  });
  m.loop = { start() {}, stop() {} };
  return { m, events, excluded, setUplink: (u) => { uplink = { ...uplink, ...u }; } };
}
const chain = (net, c, table = 'filter') => net.chains.get(`${table}/${c}`) || [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-house-test-'));
  fs.mkdirSync(path.join(tmp, 'state'));
  clock = new Date(2026, 11, 10, 12, 0, 0).getTime();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('aus und nicht möglich', () => {
  it('ohne features.house: kein Befehl, Telemetrie off', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(undefined);
    assert.deepEqual(net.calls, []);
    assert.equal(m.telemetry().state, 'off');
  });
  it('Selbsttest routing/vip nicht bestanden: nichts eingerichtet, Grund in der Telemetrie', async () => {
    const net = fakeNet();
    const { m } = make(net, { platform: () => ({ routing: { ok: true }, vip: { ok: false } }) });
    await m.apply(HOUSE);
    assert.deepEqual(net.calls, []);
    const t = m.telemetry();
    assert.deepEqual([t.state, t.problem], ['unsupported', 'no_vip']);
  });
});

describe('einrichten und Rolle', () => {
  it('Ketten, Sprünge an Platz 1, Redirects aus, normaler Weg, keepalived mit eigener Konfiguration, ip_forward', async () => {
    const net = fakeNet();
    const { m, excluded } = make(net);
    await m.apply(HOUSE);
    assert.deepEqual([...net.jumps].sort(), ['filter/FORWARD/GC_HOUSE_FWD', 'filter/OUTPUT/GC_HOUSE_OUT', 'nat/POSTROUTING/GC_HOUSE_NAT']);
    assert.deepEqual(chain(net, 'GC_HOUSE_FWD'), [`-i eth0 -o eth0 -s ${DEV}/32 -j ACCEPT`]);
    assert.ok(chain(net, 'GC_HOUSE_OUT')[0].includes('redirect -j DROP'));
    assert.deepEqual(chain(net, 'GC_HOUSE_NAT', 'nat'), [], 'normal: kein NAT');
    assert.deepEqual(net.rules, [], 'normal: kein Policy-Routing');
    assert.equal(net.pids.size, 1);
    assert.equal(net.forward, '1');
    const conf = fs.readFileSync(path.join(tmp, 'run', 'keepalived.conf'), 'utf8');
    assert.ok(conf.includes('priority 150') && conf.includes('auth_pass Abc12345'));
    assert.equal(fs.statSync(path.join(tmp, 'run', 'keepalived.conf')).mode & 0o077, 0, 'Kennwort nur für root lesbar');
    assert.equal(fs.readFileSync(path.join(tmp, 'run', 'ready'), 'utf8'), 'ok');
    assert.deepEqual(excluded.at(-1), [VIP]);
    assert.equal(m.telemetry().state, 'active');
  });
  it('Rolle aus der Adresse auf der Schnittstelle; Wechsel als Ereignis, abgeben leert Conntrack', async () => {
    const net = fakeNet();
    const { m, events } = make(net);
    await m.apply(HOUSE);
    fs.writeFileSync(path.join(tmp, 'run', 'state'), 'BACKUP 1765400000\n');
    await m.tick();
    assert.equal(m.telemetry().role, 'backup');
    net.vip = true;
    await m.tick();
    assert.deepEqual([m.telemetry().role, m.telemetry().holds], ['master', true]);
    net.calls.length = 0;
    net.vip = false;
    await m.tick();
    assert.deepEqual(events.filter((e) => e.kind === 'house_role').map((e) => e.role), ['backup', 'master', 'backup']);
    assert.ok(net.calls.some((c) => c[0] === 'conntrack' && c.includes(DEV)), 'nach dem Abgeben: Conntrack der Geräte geleert');
  });
  it('keepalived weg → neu gestartet', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    net.pids.clear();
    await m.tick();
    assert.equal(net.pids.size, 1);
    assert.equal(m.telemetry().keepalived.restarts, 1);
  });
  it('Firewall des Hosts entfernt einen Sprung → wieder an Platz 1', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    net.jumps.delete('filter/FORWARD/GC_HOUSE_FWD');
    await m.tick();
    assert.ok(net.jumps.has('filter/FORWARD/GC_HOUSE_FWD'));
  });
});

describe('Weg: Heimrouter ↔ LTE', () => {
  it('Notleitung aktiv → Regeln, Tabelle, NAT, beide Richtungen gezählt, Conntrack geleert; zurück → alles weg', async () => {
    const net = fakeNet();
    const { m, events, setUplink } = make(net);
    await m.apply(HOUSE);
    setUplink({ failover: true });
    net.calls.length = 0;
    await m.tick();
    assert.equal(m.telemetry().path, 'lte');
    assert.deepEqual(net.rules.sort(), [N.PRIO_MAIN, N.PRIO_HOUSE]);
    assert.ok(net.calls.some((c) => c.join(' ').includes(`default via 192.0.2.1 dev eth0 src 192.0.2.254 table ${N.TABLE}`)));
    assert.ok(chain(net, 'GC_HOUSE_NAT', 'nat')[0].includes('MASQUERADE'));
    assert.equal(chain(net, 'GC_HOUSE_FWD').length, 2);
    assert.ok(chain(net, 'GC_HOUSE_LTE').some((r) => r.includes('hashlimit')), 'Drosselung je Gerät');
    assert.ok(net.calls.some((c) => c[0] === 'conntrack' && c.includes('-s') && c.includes(DEV)));
    assert.deepEqual(events.filter((e) => e.kind === 'house_path').map((e) => e.path), ['lte']);
    setUplink({ failover: false });
    net.calls.length = 0;
    await m.tick();
    assert.equal(m.telemetry().path, 'lan');
    assert.deepEqual(net.rules, []);
    assert.deepEqual(chain(net, 'GC_HOUSE_NAT', 'nat'), []);
    assert.deepEqual(chain(net, 'GC_HOUSE_FWD'), [`-i eth0 -o eth0 -s ${DEV}/32 -j ACCEPT`]);
    assert.ok(net.calls.some((c) => c[0] === 'conntrack'), 'zurück: Conntrack geleert');
    assert.deepEqual(events.filter((e) => e.kind === 'house_path').map((e) => e.path), ['lte', 'lan']);
  });
  it('ohne eingerichtete Notleitung bleibt der Weg beim Heimrouter (Hinweis no_uplink)', async () => {
    const net = fakeNet();
    const { m, setUplink } = make(net);
    setUplink({ applied: null, failover: true });
    await m.apply(HOUSE);
    await m.tick();
    assert.equal(m.telemetry().path, 'lan');
    assert.ok(m.telemetry().hints.includes('no_uplink'));
  });
  it('fehlt hashlimit: Drosselung aus (Hinweis), Weiterleiten läuft', async () => {
    const net = fakeNet({ failOn: (bin, args) => bin === 'iptables' && args.includes('hashlimit') });
    const { m, setUplink } = make(net);
    await m.apply(HOUSE);
    setUplink({ failover: true });
    await m.tick();
    assert.equal(m.telemetry().path, 'lte');
    assert.ok(m.telemetry().hints.includes('no_throttle'));
  });
});

describe('Topf „Geräte“', () => {
  it('Bytes über LTE je Gerät; 80 % → warn, voll → exhausted und Sperre nur der Geräte; neuer Monat hebt sie auf', async () => {
    const net = fakeNet();
    const { m, events, setUplink } = make(net);
    await m.apply(HOUSE);
    setUplink({ failover: true });
    await m.tick();
    net.lteBytes = { up: 300_000, down: 600_000 };
    await m.tick();
    const t = m.telemetry();
    assert.equal(t.bytes.today, 900_000);
    assert.deepEqual(t.devBytes, [900_000]);
    assert.deepEqual(m.bytes(), { devToday: 900_000, devMonth: 900_000 });
    assert.deepEqual(events.filter((e) => e.kind === 'house_volume').map((e) => e.level), ['warn']);
    net.lteBytes = { up: 400_000, down: 700_000 };
    await m.tick();
    assert.deepEqual(events.filter((e) => e.kind === 'house_volume').map((e) => `${e.level}/${e.period}`), ['warn/month', 'exhausted/month']);
    assert.equal(m.telemetry().exhausted, true);
    assert.ok(chain(net, 'GC_HOUSE_LTE')[0].endsWith('-j DROP'), 'Sperre zuerst');
    clock = new Date(2027, 0, 2, 12, 0, 0).getTime();
    await m.tick();
    assert.equal(m.telemetry().exhausted, false);
    assert.ok(!chain(net, 'GC_HOUSE_LTE').some((r) => r === '-j DROP'));
  });
  it('Tagesgrenze sperrt auch', async () => {
    const net = fakeNet();
    const { m, events, setUplink } = make(net);
    await m.apply({ ...HOUSE, limitMb: 0, dayLimitMb: 1 });
    setUplink({ failover: true });
    await m.tick();
    net.lteBytes = { up: MB, down: 10 };
    await m.tick();
    assert.ok(events.some((e) => e.kind === 'house_volume' && e.level === 'exhausted' && e.period === 'day'));
  });
});

describe('abräumen', () => {
  it('ausschalten: keepalived beendet, Adresse, Regeln, Sprünge, Ketten weg, ip_forward zurück', async () => {
    const net = fakeNet();
    const { m, setUplink, events, excluded } = make(net);
    await m.apply(HOUSE);
    setUplink({ failover: true });
    net.vip = true;
    await m.tick();
    await m.apply(undefined);
    assert.equal(net.pids.size, 0);
    assert.equal(net.vip, false);
    assert.deepEqual(net.rules, []);
    assert.equal(net.jumps.size, 0);
    assert.equal(net.chains.size, 0);
    assert.equal(net.forward, '0');
    assert.ok(events.some((e) => e.kind === 'house_role' && e.role === 'off' && e.was === 'master'));
    assert.deepEqual(excluded.at(-1), []);
    assert.equal(fs.existsSync(path.join(tmp, 'run', 'keepalived.conf')), false, 'Kennwort-Datei weg');
    assert.equal(m.telemetry().state, 'off');
  });
  it('Fehler mitten im Einrichten (keepalived startet nicht) → alles wieder weg, nach 30 s neuer Versuch', async () => {
    let fail = true;
    const net = fakeNet({ failOn: (bin) => bin === 'keepalived' && fail });
    const { m } = make(net);
    await m.apply(HOUSE);
    assert.equal(net.jumps.size, 0);
    assert.equal(net.chains.size, 0);
    assert.equal(net.forward, '0');
    assert.equal(m.telemetry().state, 'error');
    assert.match(m.telemetry().problem, /keepalived/);
    fail = false;
    clock += 10_000;
    await m.tick();
    assert.equal(m.telemetry().state, 'error', 'noch nicht – erst nach 30 s');
    clock += 25_000;
    await m.tick();
    assert.equal(m.telemetry().state, 'active');
  });
  it('Fehler beim Wegwechsel (Regel nicht gesetzt) → Takt meldet, Gateway nicht bereit (keepalived gibt ab)', async () => {
    const net = fakeNet({ failOn: (bin, args) => bin === 'ip' && args.includes('rule') && args.includes('add') });
    const { m, setUplink } = make(net);
    await m.apply(HOUSE);
    setUplink({ failover: true });
    await m.tick();
    assert.equal(fs.readFileSync(path.join(tmp, 'run', 'ready'), 'utf8'), 'fail');
    assert.match(m.telemetry().problem, /rule not set/);
  });
  it('Absturz: der nächste Start räumt mit dem Stand aus /state ab (auch den noch laufenden keepalived)', async () => {
    const net = fakeNet();
    const first = make(net).m;
    await first.apply(HOUSE);
    net.vip = true;
    assert.equal(net.pids.size, 1);
    // Prozess weg, ohne stop()
    const second = make(net).m;
    await second.apply(undefined);
    assert.equal(net.pids.size, 0);
    assert.equal(net.vip, false);
    assert.equal(net.jumps.size, 0);
    assert.equal(net.chains.size, 0);
    assert.equal(net.forward, '0');
  });
  it('Rollenwechsel vom Server (andere Priorität) → keepalived lädt neu, Regeln bleiben', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    await m.apply({ ...HOUSE, priority: 100, gen: 2 });
    assert.deepEqual(net.signals, ['SIGHUP']);
    assert.equal(net.pids.size, 1);
    assert.ok(fs.readFileSync(path.join(tmp, 'run', 'keepalived.conf'), 'utf8').includes('priority 100'));
  });
  it('andere Router-Adresse → erst alles weg, dann neu', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    net.vip = true;
    await m.apply({ ...HOUSE, vip: '198.51.100.11', gen: 2 });
    assert.ok(net.signals.includes('SIGTERM'));
    assert.equal(net.pids.size, 1);
    assert.ok(fs.readFileSync(path.join(tmp, 'run', 'keepalived.conf'), 'utf8').includes('198.51.100.11/24'));
  });
  it('anderes Gerät ausgewählt → Ketten neu, keepalived unverändert', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    await m.apply({ ...HOUSE, devices: [DEV, '198.51.100.51'], gen: 2 });
    assert.equal(chain(net, 'GC_HOUSE_FWD').length, 2);
    assert.deepEqual(net.signals, []);
  });
  it('Beenden des Prozesses: keepalived ordentlich beendet (Adresse geht sofort an den Partner), Regeln bleiben', async () => {
    const net = fakeNet();
    const { m } = make(net);
    await m.apply(HOUSE);
    net.vip = true;
    await m.stop();
    assert.deepEqual(net.signals, ['SIGTERM']);
    assert.equal(net.vip, false);
    assert.equal(net.jumps.size, 3, 'Regeln bleiben bis zum nächsten Start');
  });
});

describe('DNS-Filter „nur IPv4“ (src/dns/dns.js)', () => {
  const { DnsFilter } = require('../src/dns/dns');
  const { wire } = require('../src/dnsfilter-core');
  function q(type) { return wire.buildQuery({ name: 'example.org', qtype: type }); }
  function filter(mac) {
    const f = Object.create(DnsFilter.prototype);
    f.ipv4Only = new Set(['00:00:5e:00:53:01']);
    f.neighbors = { macFor: async () => mac };
    f.resolver = { handle: async () => 'forwarded' };
    return f;
  }
  it('ausgewähltes Gerät: AAAA und HTTPS leer (NOERROR), A normal', async () => {
    const f = filter('00:00:5e:00:53:01');
    for (const t of [wire.TYPE.AAAA, wire.TYPE.HTTPS]) {
      const r = wire.parseResponse(await f._handle(q(t), { ip: DEV }));
      assert.deepEqual([r.rcode, r.answers.length], [0, 0]);
    }
    assert.equal(await f._handle(q(wire.TYPE.A), { ip: DEV }), 'forwarded');
    assert.equal(f.ipv4OnlyAnswered, 2);
  });
  it('alle anderen Geräte: unverändert', async () => {
    assert.equal(await filter('00:00:5e:00:53:99')._handle(q(wire.TYPE.AAAA), { ip: '198.51.100.60' }), 'forwarded');
    assert.equal(await filter(null)._handle(q(wire.TYPE.AAAA), { ip: '198.51.100.60' }), 'forwarded');
  });
});

// ─── Schritt 6: Lastverteilung mit zwei Router-Adressen ───────────────────

describe('Lastverteilung (zwei Router-Adressen)', () => {
  const LB = { ...HOUSE, devices: [DEV, DEV2], limitMb: 0, b: { vip: VIPB, vrid: 43, priority: 100, devices: [DEV2] }, preemptDelayS: 60 };
  const conntrackOf = (net) => net.calls.filter((c) => c[0] === 'conntrack').map((c) => c.at(-1));
  const run = (f) => fs.writeFileSync(path.join(tmp, 'run', f[0]), `${f[1]} 1765400000\n`);

  it('einrichten: eine keepalived-Datei mit zwei Instanzen, beide Adressen nie LAN, Weiterleiten für alle Geräte', async () => {
    const net = fakeNet();
    const { m, excluded } = make(net);
    await m.apply(LB);
    const conf = fs.readFileSync(path.join(tmp, 'run', 'keepalived.conf'), 'utf8');
    assert.ok(conf.includes('vrrp_instance GC_HOUSE {') && conf.includes('vrrp_instance GC_HOUSE_B {'));
    assert.ok(conf.includes('preempt_delay 60') && !conf.includes('nopreempt'));
    assert.deepEqual(excluded.at(-1), [VIP, VIPB]);
    assert.deepEqual(chain(net, 'GC_HOUSE_FWD'), [`-i eth0 -o eth0 -s ${DEV}/32 -j ACCEPT`, `-i eth0 -o eth0 -s ${DEV2}/32 -j ACCEPT`]);
    const t = m.telemetry();
    assert.equal(t.lb, true);
    assert.deepEqual(t.vips.map((v) => v.name), ['A', 'B']);
    assert.equal(t.problemB, null);
  });

  it('Rolle je Adresse: hält B, nicht A → Ereignis mit vip B; Weg LTE gilt auch für B (master im Ereignis)', async () => {
    const net = fakeNet();
    const { m, events, setUplink } = make(net);
    await m.apply(LB);
    net.vipB = true;
    run(['state', 'BACKUP']);
    run(['state.b', 'MASTER']);
    await m.tick();
    const t = m.telemetry();
    assert.deepEqual(t.vips.map((v) => [v.name, v.role, v.holds]), [['A', 'backup', false], ['B', 'master', true]]);
    assert.equal(t.holds, false, 'holds bleibt Adresse A (Vertrag aus Schritt 5)');
    assert.ok(events.some((e) => e.kind === 'house_role' && e.vip === 'B' && e.role === 'master'));
    assert.ok(events.some((e) => e.kind === 'house_role' && e.vip === 'A' && e.role === 'backup'));
    setUplink({ failover: true });
    await m.tick();
    const p = events.find((e) => e.kind === 'house_path');
    assert.deepEqual([p.path, p.master], ['lte', true]);
    assert.equal(chain(net, 'GC_HOUSE_NAT', 'nat').length, 2, 'NAT für alle Geräte');
  });

  it('beide Adressen gehalten (Partner weg), dann B abgegeben → nur die Verbindungen der B-Geräte vergessen', async () => {
    const net = fakeNet();
    const { m, events } = make(net);
    await m.apply(LB);
    net.vip = true;
    net.vipB = true;
    run(['state', 'MASTER']);
    run(['state.b', 'MASTER']);
    await m.tick();
    assert.deepEqual(m.telemetry().vips.map((v) => v.holds), [true, true]);
    net.calls.length = 0;
    // der Partner ist zurück und holt B nach der Wartezeit zurück
    net.vipB = false;
    run(['state.b', 'BACKUP']);
    await m.tick();
    assert.deepEqual(conntrackOf(net), [DEV2, DEV2], 'nur das Gerät an B');
    assert.ok(events.some((e) => e.kind === 'house_role' && e.vip === 'B' && e.role === 'backup'));
    assert.equal(m.telemetry().vips[0].holds, true, 'A bleibt');
  });

  it('Lastverteilung aus: keepalived lädt ohne B neu, A bleibt; eine liegengebliebene B wird entfernt', async () => {
    const net = fakeNet();
    const { m, events, excluded } = make(net);
    await m.apply(LB);
    net.vip = true;
    net.vipB = true;
    run(['state', 'MASTER']);
    run(['state.b', 'MASTER']);
    await m.tick();
    const pid = [...net.pids][0];
    const { b, preemptDelayS, ...single } = LB;
    assert.ok(b && preemptDelayS);
    await m.apply(single);
    assert.ok(net.pids.has(pid), 'kein Neustart – A bleibt gehalten');
    assert.ok(net.signals.includes('SIGHUP'));
    const conf = fs.readFileSync(path.join(tmp, 'run', 'keepalived.conf'), 'utf8');
    assert.equal(conf.includes('GC_HOUSE_B'), false);
    assert.ok(conf.includes('nopreempt'));
    assert.deepEqual(excluded.at(-1), [VIP]);
    await m.tick();
    assert.equal(net.vipB, false, 'B ist weg');
    assert.equal(net.vip, true, 'A ist noch da');
    assert.equal(fs.existsSync(path.join(tmp, 'run', 'state.b')), false);
    assert.ok(events.some((e) => e.kind === 'house_role' && e.vip === 'B' && e.role === 'off'));
    assert.equal(m.telemetry().lb, false);
  });

  it('ausschalten und Beenden: beide Adressen weg, state.b gelöscht', async () => {
    const net = fakeNet();
    const { m, events } = make(net);
    await m.apply(LB);
    net.vip = true;
    net.vipB = true;
    run(['state', 'MASTER']);
    run(['state.b', 'BACKUP']);
    await m.tick();
    await m.stop();
    assert.deepEqual([net.vip, net.vipB], [false, false]);
    await m.apply(undefined);
    assert.equal(fs.existsSync(path.join(tmp, 'run', 'state.b')), false);
    assert.deepEqual(events.filter((e) => e.role === 'off').map((e) => e.vip).sort(), ['A', 'B']);
  });

  it('Absturz mit gehaltener B: der nächste Start entfernt beide Adressen', async () => {
    const net = fakeNet();
    const a = make(net);
    await a.m.apply(LB);
    net.pids.clear();
    net.vip = true;
    net.vipB = true;
    const b = make(net);
    await b.m.apply(undefined);
    assert.deepEqual([net.vip, net.vipB], [false, false]);
  });

  it('Weg LTE: hat der Kernel die Routen der Tabelle gelöscht (Schnittstelle kurz weg), setzt der Takt sie neu', async () => {
    const net = fakeNet();
    const { m, setUplink } = make(net);
    await m.apply(LB);
    setUplink({ failover: true });
    await m.tick();
    net.calls.length = 0;
    await m.tick();
    const shown = net.calls.find((c) => c[0] === 'ip' && c.includes('show') && c.includes(String(N.TABLE)));
    assert.ok(shown, 'Tabelle geprüft');
    assert.ok(net.calls.some((c) => c[0] === 'ip' && c.includes('default') && c.includes('192.0.2.1') && c.includes(String(N.TABLE))), 'Default-Route neu');
    assert.equal(N.hasDefault('192.0.2.0/24 dev eth0 scope link\ndefault via 192.0.2.1 dev eth0 src 192.0.2.254'), true);
    assert.equal(N.hasDefault('192.0.2.0/24 dev eth0 scope link'), false);
  });

  it('gemeinsamer Topf: der Server meldet ihn voll → Geräte über LTE gesperrt, ohne eigenes Ereignis', async () => {
    const net = fakeNet();
    const { m, events, setUplink } = make(net);
    await m.apply(LB);
    setUplink({ failover: true });
    await m.tick();
    assert.equal(chain(net, 'GC_HOUSE_LTE').includes('-j DROP'), false);
    await m.apply({ ...LB, block: 'month' });
    await m.tick();
    assert.equal(chain(net, 'GC_HOUSE_LTE')[0], '-j DROP');
    assert.equal(m.telemetry().exhausted, true);
    assert.equal(m.telemetry().blocked, 'month');
    assert.equal(events.some((e) => e.kind === 'house_volume'), false);
    await m.apply(LB);
    await m.tick();
    assert.equal(chain(net, 'GC_HOUSE_LTE').includes('-j DROP'), false, 'Sperre aufgehoben');
  });
});
