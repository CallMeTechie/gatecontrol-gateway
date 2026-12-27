'use strict';
// Notleitung (docs/uplink-failover.md): der Manager mit nachgebautem `ip`/`iptables`/`wg` –
// standardmäßig aus und ohne jeden Eingriff, Einrichten (zweite Adresse, Tabelle, Quellregel,
// Zähler), Umschalten nur des Wegs zum Server, Zurückschalten, Testlauf, Datenlimit, Ereignisse,
// Selbsttest und Fähigkeit, Aufräumen. Alle Adressen aus den Dokumentationsbereichen (RFC 5737).
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UplinkManager, REPORT_PATH, STATE_FILE } = require('../src/uplink/uplink');
const { STABLE_MS } = require('../src/uplink/machine');
const N = require('../src/uplink/net');
const pin = require('../src/uplink/pin');
const logger = require('../src/logger');

const ROUTER = '192.0.2.1';
const OWN = '192.0.2.250';
const LAN_IP = '198.51.100.20';
const HOME_ROUTER = '198.51.100.1';
const SERVER_IP = '203.0.113.10';
const ENDPOINT_IP = '203.0.113.11';
const MB = 1024 * 1024;

function fakeIo({ ruleFails = null, wgKeepalive = '25', wgDumpFails = null, wgSetFails = null } = {}) {
  const calls = [];
  const st = { addrs: new Set(), rules: [], counters: { in: 0, out: 0 }, chains: new Set(), jumps: 0 };
  const ok = (stdout = '') => ({ ok: true, stdout, stderr: '', code: 0 });
  const bad = (stderr) => ({ ok: false, stdout: '', stderr, code: 1 });
  async function exec(bin, args) {
    const line = `${bin} ${args.join(' ')}`;
    calls.push(line);
    if (bin === 'wg') {
      if (args[0] === 'set') return wgSetFails ? bad(wgSetFails) : ok();
      if (args[2] === 'dump') return wgDumpFails ? bad(wgDumpFails) : ok(`PRIV\tPUB\t40404\toff\nPUBKEY=\tPSK\t${ENDPOINT_IP}:51820\t10.8.0.0/24\t0\t1000\t2000\t${wgKeepalive}\n`);
      if (args[2] === 'endpoints') return ok(`PUBKEY=\t${ENDPOINT_IP}:51820\n`);
      if (args[2] === 'transfer') return ok('PUBKEY=\t1000\t2000\n');
      return ok();
    }
    if (bin === 'ip') {
      if (args.includes('rule') && args.includes('add')) {
        if (ruleFails) return bad(ruleFails);
        st.rules.push({ prio: Number(args[args.indexOf('priority') + 1]), text: line });
        return ok();
      }
      if (args.includes('rule') && args.includes('del')) {
        const prio = Number(args[args.indexOf('priority') + 1]);
        const i = st.rules.findIndex((r) => r.prio === prio);
        if (i < 0) return bad('RTNETLINK answers: No such file or directory');
        st.rules.splice(i, 1);
        return ok();
      }
      if (args.includes('addr') && args.includes('show')) return ok([...st.addrs].map((a) => `2: eth0    inet ${a} brd x scope global eth0`).join('\n'));
      if (args.includes('addr') && args.includes('add')) { st.addrs.add(args[3]); return ok(); }
      if (args.includes('addr') && args.includes('del')) { st.addrs.delete(args[3]); return ok(); }
      return ok();
    }
    if (bin === 'iptables') {
      if (args.includes('-L') && args.includes(N.CHAIN_IN)) return ok(`Chain ${N.CHAIN_IN} (1 references)\n    pkts      bytes target     prot opt in     out     source               destination\n      10 ${st.counters.in} RETURN     0    --  *      *       0.0.0.0/0            0.0.0.0/0\n`);
      if (args.includes('-L') && args.includes(N.CHAIN_OUT)) return ok(`Chain ${N.CHAIN_OUT} (1 references)\n    pkts      bytes target     prot opt in     out     source               destination\n      10 ${st.counters.out} RETURN     0    --  *      *       0.0.0.0/0            0.0.0.0/0\n`);
      if (args.includes('-N')) st.chains.add(args[args.length - 1]);
      if (args.includes('-X')) st.chains.delete(args[args.length - 1]);
      return ok();
    }
    return ok();
  }
  return { exec, calls, st };
}

// Neuer Port, Absenderadresse vergessen, sofort ein Keepalive (uplink.js _rebindWg)
const REBIND = `wg set gatecontrol0 listen-port 0 peer PUBKEY= endpoint ${ENDPOINT_IP}:51820 persistent-keepalive 0 peer PUBKEY= persistent-keepalive 25`;
const wgSets = (x) => x.io.calls.filter((c) => c.startsWith('wg set'));

function setup({ ruleFails = null, wgKeepalive, wgDumpFails, wgSetFails, stateDir = null, cfg = {} } = {}) {
  let t = new Date(2026, 11, 10, 12, 0, 0).getTime();
  const io = fakeIo({ ruleFails, wgKeepalive, wgDumpFails, wgSetFails });
  const posts = [];
  const net = { primary: true, backup: true, homeRouter: true, routerPing: true, https: true };
  const excluded = [];
  const probes = {
    tcpFrom: async (src) => ({ ok: src === OWN ? net.backup : net.primary, ms: 20 }),
    pingFrom: async (src, dst) => ({ ok: dst === HOME_ROUTER ? net.homeRouter : net.routerPing, ms: 3 }),
    httpsTestFrom: async (src) => ({ ok: src === OWN && net.https, ms: 410, status: net.https ? 200 : 502, bytes: 40 }),
  };
  const mgr = new UplinkManager({
    config: { serverUrl: 'https://gc.example.test', apiToken: 'gc_gw_x', wg: { endpoint: 'gc.example.test:51820' } },
    io, stateDir,
    reporter: { post: async (p, body) => { posts.push({ path: p, body: JSON.parse(JSON.stringify(body)) }); return { ok: true, status: 200 }; } },
    lan: () => ({ iface: 'eth0', lanIp: LAN_IP }),
    homeRouter: () => HOME_ROUTER,
    resolve: async () => [SERVER_IP],
    excludeAddresses: (list) => excluded.push(list.slice()),
    probes, now: () => t, rand: () => 0.5, bootId: 'b00t',
  });
  const raw = { enabled: true, router: ROUTER, address: OWN, prefix: 24, testIntervalMin: 30, limitMb: 500, ...cfg };
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) { t += 10_000; await mgr.tick(); } };
  const events = () => posts.flatMap((p) => p.body.events);
  return { mgr, io, posts, net, excluded, probes, raw, tick, events, advance: (ms) => { t += ms; }, now: () => t };
}

afterEach(() => { pin.setActive(false); pin.setPins({}); });

describe('uplink manager: standardmäßig aus', () => {
  it('ohne features.uplink: kein Befehl, keine Regel, keine Adresse', async () => {
    const x = setup();
    await x.mgr.apply(undefined);
    await x.mgr.apply({ enabled: false, router: ROUTER, address: OWN });
    await x.mgr.tick();
    assert.deepEqual(x.io.calls, []);
    assert.equal(x.mgr.telemetry().state, 'off');
    assert.equal(pin.metered(), false);
  });
});

describe('uplink manager: Selbsttest und Fähigkeit', () => {
  it('besteht mit ip rule/route und iptables → failover-uplink, Zähler iptables', async () => {
    const x = setup();
    const p = await x.mgr.runSelfTest();
    assert.equal(p.ok, true);
    assert.equal(p.counter, 'iptables');
    assert.equal(x.mgr.capable(), true);
    assert.deepEqual(x.mgr.platformCheck(), { failoverUplink: { ok: true, reason: null, counter: 'iptables' } });
    // Prüfregel und Prüfroute werden sofort wieder gelöscht
    assert.ok(x.io.calls.some((c) => c.includes('rule del from 192.0.2.254/32')));
    assert.ok(x.io.calls.some((c) => c.includes('route del unreachable 198.51.100.254/32')));
    assert.equal(x.io.st.rules.length, 0);
  });

  it('ohne Policy-Routing: keine Fähigkeit, Grund für das Portal, Einschalten ändert nichts', async () => {
    const x = setup({ ruleFails: 'RTNETLINK answers: Operation not supported' });
    await x.mgr.apply(x.raw);
    assert.equal(x.mgr.capable(), false);
    assert.equal(x.mgr.platformCheck().failoverUplink.reason, 'no_policy_routing');
    assert.equal(x.mgr.telemetry().state, 'unsupported');
    assert.ok(!x.io.calls.some((c) => c.includes('addr add')));
  });

  it('ohne Rechte: Grund no_permission', async () => {
    const x = setup({ ruleFails: 'RTNETLINK answers: Operation not permitted' });
    await x.mgr.runSelfTest();
    assert.equal(x.mgr.platformCheck().failoverUplink.reason, 'no_permission');
  });
});

describe('uplink manager: Einrichten, Umschalten, Zurückschalten', () => {
  it('setzt zweite Adresse, Tabelle, Quellregel und Zähler – und nimmt die Adresse aus dem LAN', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    assert.ok(x.io.st.addrs.has(`${OWN}/24`));
    assert.ok(x.io.calls.includes(`ip -4 route replace default via ${ROUTER} dev eth0 src ${OWN} table ${N.TABLE}`));
    assert.ok(x.io.calls.includes(`ip -4 route replace 192.0.2.0/24 dev eth0 src ${OWN} table ${N.TABLE}`));
    assert.deepEqual(x.io.st.rules.map((r) => r.prio), [N.PRIO_FROM]);
    assert.ok(x.io.st.chains.has(N.CHAIN_IN) && x.io.st.chains.has(N.CHAIN_OUT));
    assert.deepEqual(x.excluded[x.excluded.length - 1], [OWN]);
    // Normalbetrieb: keine Regel für den Server
    assert.ok(!x.io.st.rules.some((r) => r.prio === N.PRIO_TO));
    assert.equal(x.mgr.telemetry().state, 'standby');
  });

  it('Festnetz weg: nach 3 Prüfungen Weg zum Server über den Ersatzrouter, Ereignis failover', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    x.net.homeRouter = false;
    await x.tick(2);
    assert.equal(x.mgr.telemetry().active, 'lan');
    await x.tick(1);
    const tel = x.mgr.telemetry();
    assert.equal(tel.active, 'backup');
    assert.equal(tel.cause, 'router');
    const to = x.io.st.rules.filter((r) => r.prio === N.PRIO_TO).map((r) => r.text);
    assert.ok(to.some((r) => r.includes(`to ${SERVER_IP}/32`)));
    assert.ok(to.some((r) => r.includes(`to ${ENDPOINT_IP}/32`)));
    // Prüfung des Festnetz-Wegs bleibt auf dem Festnetz
    assert.ok(x.io.st.rules.some((r) => r.prio === N.PRIO_LAN && r.text.includes(`from ${LAN_IP}/32 to ${SERVER_IP}/32 lookup main`)));
    // WireGuard vergisst seine Absenderadresse – erst, wenn die Regeln stehen
    assert.deepEqual(wgSets(x), [REBIND]);
    assert.ok(x.io.calls.indexOf(REBIND) > x.io.calls.findLastIndex((c) => c.includes('rule add')));
    assert.equal(pin.metered(), true);
    const ev = x.events().find((e) => e.kind === 'failover');
    assert.equal(ev.cause, 'router');
    assert.equal(x.posts[0].path, REPORT_PATH);
    // nie eine Adresse in den Ereignissen
    assert.ok(!JSON.stringify(x.events()).includes('192.0.2.'));
  });

  it('WireGuard neu binden: je Wechsel genau einmal, nie auf den gleichen Port (den übergeht der Kernel-Treiber)', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(6);
    assert.deepEqual(wgSets(x), [REBIND]);
    x.net.primary = true;
    await x.tick(STABLE_MS / 10_000 + 5);
    assert.equal(x.mgr.telemetry().active, 'lan');
    assert.deepEqual(wgSets(x), [REBIND, REBIND]);
    assert.ok(x.io.calls.lastIndexOf(REBIND) > x.io.calls.findLastIndex((c) => c.includes(`rule del priority ${N.PRIO_TO}`)));
  });

  it('ohne Keepalive bleibt er aus; Peers nicht lesbar: wenigstens ein neuer Port', async () => {
    const x = setup({ wgKeepalive: 'off' });
    await x.mgr._rebindWg();
    assert.deepEqual(wgSets(x), [`wg set gatecontrol0 listen-port 0 peer PUBKEY= endpoint ${ENDPOINT_IP}:51820`]);
    const y = setup({ wgDumpFails: 'Unable to access interface' });
    await y.mgr._rebindWg();
    assert.deepEqual(wgSets(y), ['wg set gatecontrol0 listen-port 0']);
  });

  it('Neubinden scheitert: Meldung im Protokoll, umgeschaltet wird trotzdem', async (t) => {
    const warn = t.mock.method(logger, 'warn', () => {});
    const logged = (text) => warn.mock.calls.filter((c) => String(c.arguments[1]).includes(text));
    const x = setup({ wgSetFails: 'Unable to modify interface: Address in use' });
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(3);
    assert.equal(x.mgr.telemetry().active, 'backup');
    assert.equal(logged('rebind failed').length, 1);
    assert.match(logged('rebind failed')[0].arguments[0].err, /Address in use/);
  });

  // Darauf verlässt sich _rebindWg (danach gilt ein neuer, zufälliger Port)
  it('die WireGuard-Konfiguration des Gateways setzt keinen festen Port', () => {
    const { buildWgConfFile } = require('../src/core/wireguard');
    assert.doesNotMatch(buildWgConfFile({ wg: { privateKey: 'x', address: '10.8.0.2/24', serverPublicKey: 'y', endpoint: `${ENDPOINT_IP}:51820` } }), /ListenPort/i);
  });

  it('Ursache isp, wenn der Heimrouter noch antwortet', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(3);
    assert.equal(x.events().find((e) => e.kind === 'failover').cause, 'isp');
  });

  it('Festnetz 3 Min. stabil: Regeln weg, Ereignis restored mit Datenmenge', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(3);
    x.io.st.counters.in = 3 * MB;
    x.io.st.counters.out = 1 * MB;
    await x.tick(1);
    x.net.primary = true;
    await x.tick(STABLE_MS / 10_000 + 1);
    assert.equal(x.mgr.telemetry().active, 'lan');
    assert.ok(!x.io.st.rules.some((r) => r.prio === N.PRIO_TO || r.prio === N.PRIO_LAN));
    assert.ok(x.io.st.rules.some((r) => r.prio === N.PRIO_FROM));
    assert.equal(pin.metered(), false);
    const r = x.events().find((e) => e.kind === 'restored');
    assert.ok(r);
    assert.equal(r.bytes, 4 * MB);
  });

  it('Server auf beiden Wegen weg: kein Umschalten', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    x.net.backup = false;
    await x.tick(5);
    assert.equal(x.mgr.telemetry().active, 'lan');
    assert.deepEqual(x.events().map((e) => e.kind), ['both_down']);
  });
});

describe('uplink manager: Testlauf', () => {
  it('regelmäßig: Router antwortet, TLS zum Server von der zweiten Adresse', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.advance(31 * 60_000);
    await x.tick(1);
    const b = x.mgr.telemetry().backup;
    assert.equal(b.state, 'ok');
    assert.equal(b.lastTestOk, true);
    assert.equal(b.lastTestMs, 410);
  });

  it('2 Tests in Folge fehlgeschlagen → backup_down (Grund), wieder ok → backup_up', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.routerPing = false;
    x.advance(31 * 60_000);
    await x.tick(1);
    assert.equal(x.events().length, 0);
    x.advance(31 * 60_000);
    await x.tick(1);
    assert.deepEqual(x.events().map((e) => [e.kind, e.reason]), [['backup_down', 'router']]);
    assert.equal(x.mgr.telemetry().backup.state, 'down');
    x.net.routerPing = true;
    x.advance(31 * 60_000);
    await x.tick(1);
    assert.deepEqual(x.events().map((e) => e.kind), ['backup_down', 'backup_up']);
  });

  it('„Jetzt testen“ (neue Kennung): sofort, mit Ereignis test; dieselbe Kennung nicht erneut', async () => {
    const x = setup();
    await x.mgr.apply({ ...x.raw, test: 1765400000000 });
    await x.tick(1);
    assert.deepEqual(x.events().map((e) => [e.kind, e.ok]), [['test', true]]);
    await x.mgr.apply({ ...x.raw, test: 1765400000000 });
    await x.tick(1);
    assert.equal(x.events().filter((e) => e.kind === 'test').length, 1);
  });
});

describe('uplink manager: Datenzähler und Limit', () => {
  it('80 % → volume warn, 100 % → exhausted und WireGuard über die Ersatzleitung gesperrt', async () => {
    const x = setup({ cfg: { limitMb: 10 } });
    await x.mgr.apply(x.raw);
    await x.tick(1); // erster Zählerstand
    x.net.primary = false;
    await x.tick(3);
    x.io.st.counters.out = 8.5 * MB;
    await x.tick(1);
    assert.deepEqual(x.events().filter((e) => e.kind === 'volume').map((e) => e.level), ['warn']);
    x.io.st.counters.out = 11 * MB;
    await x.tick(1);
    assert.deepEqual(x.events().filter((e) => e.kind === 'volume').map((e) => e.level), ['warn', 'exhausted']);
    assert.ok(x.io.calls.includes(`iptables -w -I ${N.CHAIN_OUT} 1 -d ${ENDPOINT_IP}/32 -p udp --dport 51820 -j DROP`));
    const tel = x.mgr.telemetry();
    assert.equal(tel.exhausted, true);
    assert.equal(tel.bytes.gwMonth, 11 * MB);
    // Limit erhöht: Sperre sofort weg
    await x.mgr.apply({ ...x.raw, limitMb: 100 });
    await x.tick(1);
    assert.equal(x.mgr.telemetry().exhausted, false);
    assert.ok(x.io.calls.includes(`iptables -w -D ${N.CHAIN_OUT} -d ${ENDPOINT_IP}/32 -p udp --dport 51820 -j DROP`));
  });
});

describe('uplink manager: Ausschalten, Zustand, Telemetrie', () => {
  it('Ausschalten räumt alles weg, was die Notleitung gesetzt hat', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(3);
    await x.mgr.apply({ enabled: false });
    assert.equal(x.io.st.rules.length, 0);
    assert.equal(x.io.st.addrs.size, 0);
    assert.equal(x.io.st.chains.size, 0);
    assert.ok(x.io.calls.includes(`ip -4 route flush table ${N.TABLE}`));
    assert.deepEqual(x.excluded[x.excluded.length - 1], []);
    assert.equal(pin.metered(), false);
    assert.equal(x.mgr.telemetry().state, 'off');
  });

  it('speichert Puffer und Notbetrieb in /state und räumt nach einem Neustart im ausgeschalteten Zustand auf', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-uplink-'));
    try {
      const x = setup({ stateDir: dir });
      x.mgr.reporter.post = async () => ({ ok: false, status: 503 });
      await x.mgr.apply(x.raw);
      x.net.primary = false;
      await x.tick(3);
      const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
      assert.equal(saved.machine.state, 'failover');
      assert.equal(saved.queue[0].kind, 'failover');
      assert.equal(saved.applied.address, OWN);
      const y = setup({ stateDir: dir });
      assert.equal(y.mgr.machine.state, 'failover');
      assert.equal(y.mgr.queue.length, 1);
      await y.mgr.apply(undefined);
      assert.ok(y.io.calls.includes(`ip -4 addr del ${OWN}/24 dev eth0`));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('Telemetrie ohne Adressen', async () => {
    const x = setup();
    await x.mgr.apply(x.raw);
    x.net.primary = false;
    await x.tick(3);
    const tel = x.mgr.telemetry();
    const s = JSON.stringify(tel);
    for (const ip of [ROUTER, OWN, LAN_IP, SERVER_IP, ENDPOINT_IP, HOME_ROUTER]) assert.ok(!s.includes(ip), ip);
    assert.equal(tel.state, 'failover');
    assert.equal(tel.limitBytes, 500 * MB);
  });
});
