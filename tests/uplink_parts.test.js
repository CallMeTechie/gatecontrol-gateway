'use strict';
// Notleitung (docs/uplink-failover.md): Eingabeprüfung von features.uplink, Argumentlisten für
// ip/iptables, Zählerausgabe, Datenzähler (Tag/Monat, 80 %/100 %), gemerkte Server-Adressen,
// die zweite Adresse zählt nicht als LAN. Adressen nur aus den Dokumentationsbereichen.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const { normalizeUplink } = require('../src/uplink/config');
const N = require('../src/uplink/net');
const { Volume, MB } = require('../src/uplink/volume');
const pin = require('../src/uplink/pin');
const { lanSubnets, primaryLanIp, excludeAddresses } = require('../src/discovery/lanInterfaces');

describe('uplink config: features.uplink', () => {
  it('fehlt oder aus → aus', () => {
    assert.equal(normalizeUplink(undefined).enabled, false);
    assert.equal(normalizeUplink({ enabled: 'yes' }).enabled, false);
    assert.equal(normalizeUplink({ enabled: false, router: '192.0.2.1', address: '192.0.2.250' }).enabled, false);
  });
  it('gültig: Router und eigene Adresse im selben Netz, Standards 30 Min. / 500 MB', () => {
    const c = normalizeUplink({ enabled: true, router: '192.0.2.1', address: '192.0.2.250', prefix: 24 });
    assert.equal(c.enabled, true);
    assert.equal(c.network, '192.0.2.0');
    assert.equal(c.testIntervalMin, 30);
    assert.equal(c.limitMb, 500);
  });
  it('lehnt ungültige Adressen ab (fremdes Netz, gleich, Netz-/Broadcast, Loopback, Multicast)', () => {
    for (const [router, address, prefix] of [
      ['192.0.2.1', '198.51.100.2', 24], ['192.0.2.1', '192.0.2.1', 24], ['192.0.2.0', '192.0.2.5', 24],
      ['192.0.2.1', '192.0.2.255', 24], ['127.0.0.1', '127.0.0.2', 8], ['224.0.0.1', '224.0.0.2', 24], ['192.0.2.1', 'x', 24],
    ]) {
      const c = normalizeUplink({ enabled: true, router, address, prefix });
      assert.equal(c.enabled, false, `${router} ${address}`);
      assert.equal(c.problem, 'bad_address');
    }
  });
  it('begrenzt Intervall und Limit', () => {
    const c = normalizeUplink({ enabled: true, router: '192.0.2.1', address: '192.0.2.2', testIntervalMin: 1, limitMb: -5 });
    assert.equal(c.testIntervalMin, 5);
    assert.equal(c.limitMb, 500);
    assert.equal(normalizeUplink({ enabled: true, router: '192.0.2.1', address: '192.0.2.2', testIntervalMin: 99999, limitMb: 0 }).testIntervalMin, 1440);
    assert.equal(normalizeUplink({ enabled: true, router: '192.0.2.1', address: '192.0.2.2', limitMb: 0 }).limitMb, 0);
  });
});

describe('uplink net: Argumentlisten', () => {
  it('Regeln mit festen Prioritäten und eigener Tabelle', () => {
    assert.deepEqual(N.ruleFromArgs('add', '192.0.2.250'), ['-4', 'rule', 'add', 'from', '192.0.2.250/32', 'lookup', String(N.TABLE), 'priority', String(N.PRIO_FROM)]);
    assert.deepEqual(N.ruleToArgs('add', '203.0.113.10'), ['-4', 'rule', 'add', 'to', '203.0.113.10/32', 'lookup', String(N.TABLE), 'priority', String(N.PRIO_TO)]);
    assert.ok(N.PRIO_LAN < N.PRIO_TO && N.PRIO_TO < N.PRIO_FROM && N.PRIO_FROM < 32766);
    assert.deepEqual(N.ruleLanArgs('add', '198.51.100.20', '203.0.113.10').slice(-4), ['lookup', 'main', 'priority', String(N.PRIO_LAN)]);
  });
  it('wirft bei ungültigen Werten (nichts geht ungeprüft an ip)', () => {
    assert.throws(() => N.ruleToArgs('add', '1.2.3.4; rm -rf /'));
    assert.throws(() => N.addrAddArgs('192.0.2.1', 24, 'eth0 && x'));
    assert.throws(() => N.addrAddArgs('192.0.2.1', 33, 'eth0'));
    assert.throws(() => N.wgDropArgs('203.0.113.11', 70000));
  });
  it('liest die Bytes der RETURN-Zeile und erkennt die Adresse', () => {
    const out = 'Chain GC_UPLINK_OUT (1 references)\n    pkts      bytes target     prot opt in     out     source               destination\n       3      180 DROP       17   --  *      *       0.0.0.0/0            203.0.113.11 udp dpt:51820\n      42    12345 RETURN     0    --  *      *       0.0.0.0/0            0.0.0.0/0\n';
    assert.equal(N.parseChainBytes(out), 12345);
    assert.equal(N.parseChainDropBytes(out), 180);
    assert.equal(N.parseChainBytes('nothing'), null);
    assert.equal(N.hasAddress('2: eth0    inet 192.0.2.250/24 scope global eth0', '192.0.2.250'), true);
    assert.equal(N.hasAddress('2: eth0    inet 192.0.2.25/24 scope global eth0', '192.0.2.250'), false);
    assert.deepEqual(N.splitEndpoint('gc.example.test:51820'), { host: 'gc.example.test', port: 51820 });
    assert.equal(N.splitEndpoint('nope'), null);
    assert.deepEqual(N.ourRules(`0:\tfrom all lookup local\n${N.PRIO_TO}:\tfrom all to 203.0.113.10 lookup ${N.TABLE}\n32766:\tfrom all lookup main\n`).map((r) => r.prio), [N.PRIO_TO]);
  });
});

describe('uplink volume: Datenzähler mit Begrenzung', () => {
  const T0 = new Date(2026, 11, 10, 12, 0, 0).getTime();
  it('rechnet Differenzen an, ein kleinerer Stand zählt als Neubeginn', () => {
    const v = new Volume(null, T0);
    v.add(1000, T0);
    assert.equal(v.monthBytes, 0);
    v.add(5000, T0 + 1);
    assert.equal(v.monthBytes, 4000);
    v.add(300, T0 + 2);
    assert.equal(v.monthBytes, 4300);
    assert.equal(v.dayBytes, 4300);
  });
  it('neuer Tag / neuer Monat beginnt bei 0, Warnung je Monat einmal', () => {
    const v = new Volume(null, T0);
    v.addBytes(9 * MB, T0);
    assert.deepEqual(v.check(10, T0).map((e) => e.level), ['warn']);
    assert.deepEqual(v.check(10, T0), []);
    v.addBytes(2 * MB, T0);
    assert.deepEqual(v.check(10, T0).map((e) => e.level), ['exhausted']);
    assert.equal(v.exhausted, true);
    const nextDay = new Date(2026, 11, 11, 0, 5).getTime();
    v.addBytes(1, nextDay);
    assert.equal(v.dayBytes, 1);
    assert.equal(v.monthBytes, 11 * MB + 1);
    const nextMonth = new Date(2027, 0, 1, 0, 5).getTime();
    assert.deepEqual(v.check(10, nextMonth), []);
    assert.equal(v.monthBytes, 0);
    assert.equal(v.exhausted, false);
  });
  it('ohne Limit nie gesperrt; höheres Limit hebt die Sperre auf; übersteht den Neustart', () => {
    const v = new Volume(null, T0);
    v.addBytes(50 * MB, T0);
    assert.deepEqual(v.check(0, T0), []);
    v.check(10, T0);
    assert.equal(v.exhausted, true);
    const w = new Volume(JSON.parse(JSON.stringify(v)), T0);
    assert.equal(w.exhausted, true);
    assert.equal(w.monthBytes, 50 * MB);
    w.check(100, T0);
    assert.equal(w.exhausted, false);
  });
});

describe('uplink pin: gemerkte Server-Adressen', () => {
  afterEach(() => pin._reset());
  it('im Notbetrieb liefert dns.lookup die gemerkte Adresse, andere Namen gehen durch', async () => {
    pin.install();
    pin.setPins({ 'gc.example.test': ['203.0.113.10'] });
    pin.setActive(true);
    assert.equal(pin.metered(), true);
    const r = await new Promise((res) => dns.lookup('gc.example.test', { all: true }, (e, a) => res({ e, a })));
    assert.deepEqual(r.a, [{ address: '203.0.113.10', family: 4 }]);
    const one = await new Promise((res) => dns.lookup('GC.example.test', (e, a, f) => res({ a, f })));
    assert.deepEqual(one, { a: '203.0.113.10', f: 4 });
    const local = await new Promise((res) => dns.lookup('localhost', (e, a) => res(a)));
    assert.ok(local);
  });
  it('ohne Notbetrieb nur als Rückfall, wenn die Auflösung scheitert', async () => {
    pin.install();
    pin.setPins({ 'gc.invalid': ['203.0.113.10'] });
    const r = await new Promise((res) => dns.lookup('gc.invalid', (e, a) => res(e ? e.code : a)));
    assert.equal(r, '203.0.113.10');
    assert.equal(pin.metered(), false);
  });
});

describe('uplink: die zweite Adresse zählt nicht als LAN', () => {
  afterEach(() => excludeAddresses([]));
  const ifaces = {
    eth0: [
      { address: '198.51.100.20', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: '192.0.2.250', netmask: '255.255.255.0', family: 'IPv4', internal: false },
    ],
  };
  it('lanSubnets und primaryLanIp lassen sie aus', () => {
    assert.equal(lanSubnets('198.51.100.1', ifaces).length, 2);
    excludeAddresses(['192.0.2.250']);
    assert.deepEqual(lanSubnets('198.51.100.1', ifaces).map((s) => s.cidr), ['198.51.100.0/24']);
    assert.equal(primaryLanIp('192.0.2.1', ifaces), null);
    excludeAddresses([]);
    assert.equal(lanSubnets('198.51.100.1', ifaces).length, 2);
  });
});
