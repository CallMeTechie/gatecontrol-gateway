'use strict';
// DHCP-Rolle (docs/dhcp.md): features.dhcp prüfen, Kea-Konfiguration erzeugen, Lease-Datei lesen.
// Alle Adressen aus den Dokumentationsbereichen (RFC 5737).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/dhcp/config');
const { parseCsv, readLeases } = require('../src/dhcp/leases');
const { buildDiscover, parseReply, MAGIC } = require('../src/platform/dhcpWire');

const BASE = {
  mode: 'on', gen: 7, subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20',
  range: { start: '198.51.100.100', end: '198.51.100.199' }, excludes: [{ start: '198.51.100.150', end: '198.51.100.159' }],
  leaseKnownS: 259200, leaseNewS: 43200, dns: { mode: 'self' },
  reservations: [{ mac: '02:00:00:00:00:51', ip: '198.51.100.51', name: 'Fernseher Wohnzimmer' }],
};
const LAN = { iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24' };

describe('dhcp config: features.dhcp prüfen', () => {
  it('fehlt / unbekannter Modus → aus, ohne Problem', () => {
    assert.deepEqual(C.normalizeDhcp(undefined), { mode: 'off', gen: 0, problem: null });
    assert.equal(C.normalizeDhcp({ ...BASE, mode: 'maybe' }).mode, 'off');
  });

  it('gültig: Pools um Ausnahmen herum, Lease-Zeiten, DNS, Reservierung mit Hostname', () => {
    const c = C.normalizeDhcp(BASE);
    assert.equal(c.mode, 'on');
    assert.equal(c.gen, 7);
    assert.deepEqual(c.pools, [['198.51.100.100', '198.51.100.149'], ['198.51.100.160', '198.51.100.199']]);
    assert.equal(c.poolSize, 90);
    assert.equal(c.leaseKnownS, 259200);
    assert.equal(c.leaseNewS, 43200);
    assert.deepEqual(c.reservations, [{ mac: '02:00:00:00:00:51', ip: '198.51.100.51', hostname: 'fernseher-wohnzimmer' }]);
  });

  it('Standard-Lease-Zeiten: bekannt 3 Tage, neu 12 h (auch bei Unsinn)', () => {
    const c = C.normalizeDhcp({ ...BASE, leaseKnownS: 'x', leaseNewS: 5 });
    assert.equal(c.leaseKnownS, 3 * 24 * 3600);
    assert.equal(c.leaseNewS, 12 * 3600);
  });

  it('eigene Adresse, Router und DNS-Server liegen nie im Pool', () => {
    const c = C.normalizeDhcp({ ...BASE, self: '198.51.100.120', router: '198.51.100.100', dns: { mode: 'list', servers: ['198.51.100.130'] }, excludes: [] });
    const inPool = (ip) => c.pools.some(([s, e]) => { const n = Number(ip.split('.')[3]); return n >= Number(s.split('.')[3]) && n <= Number(e.split('.')[3]); });
    assert.ok(!inPool('198.51.100.120'));
    assert.ok(!inPool('198.51.100.100'));
    assert.ok(!inPool('198.51.100.130'));
  });

  it('Fehler: Netz, Router, eigene Adresse, Bereich, DNS-Liste', () => {
    assert.equal(C.normalizeDhcp({ ...BASE, subnet: '198.51.100.7/24' }).problem, 'bad_subnet');
    assert.equal(C.normalizeDhcp({ ...BASE, subnet: '198.51.100.0/8' }).problem, 'bad_subnet');
    assert.equal(C.normalizeDhcp({ ...BASE, router: '192.0.2.1' }).problem, 'bad_router');
    assert.equal(C.normalizeDhcp({ ...BASE, self: '198.51.100.1' }).problem, 'bad_self');
    assert.equal(C.normalizeDhcp({ ...BASE, range: { start: '198.51.100.200', end: '198.51.100.100' } }).problem, 'bad_range');
    assert.equal(C.normalizeDhcp({ ...BASE, range: { start: '198.51.100.255', end: '198.51.100.255' } }).problem, 'bad_range');
    assert.equal(C.normalizeDhcp({ ...BASE, range: { start: '198.51.100.20', end: '198.51.100.20' } }).problem, 'bad_range');
    assert.equal(C.normalizeDhcp({ ...BASE, dns: { mode: 'list', servers: ['x'] } }).problem, 'bad_dns');
  });

  it('Reservierungen: doppelte MAC/Adresse, fremdes Netz, eigene/Router-Adresse, Multicast-MAC fallen weg', () => {
    const c = C.normalizeDhcp({
      ...BASE,
      reservations: [
        { mac: '02:00:00:00:00:51', ip: '198.51.100.51', name: 'A' },
        { mac: '02-00-00-00-00-51', ip: '198.51.100.52', name: 'gleiche MAC' },
        { mac: '02:00:00:00:00:53', ip: '198.51.100.51', name: 'gleiche Adresse' },
        { mac: '02:00:00:00:00:54', ip: '192.0.2.54' },
        { mac: '02:00:00:00:00:55', ip: '198.51.100.20' },
        { mac: '02:00:00:00:00:56', ip: '198.51.100.1' },
        { mac: '01:00:5e:00:00:01', ip: '198.51.100.57' },
        { mac: '02:00:00:00:00:58', ip: '198.51.100.58', name: 'A' },
      ],
    });
    assert.deepEqual(c.reservations.map((r) => r.ip), ['198.51.100.51', '198.51.100.58']);
    assert.deepEqual(c.reservations.map((r) => r.hostname), ['a', 'a-2']);
    assert.equal(c.dropped, 6);
  });

  it('checkLan: anderes Netz, andere eigene Adresse, anderer Router', () => {
    const c = C.normalizeDhcp(BASE);
    assert.equal(C.checkLan(c, LAN, '198.51.100.1'), null);
    assert.equal(C.checkLan(c, { ...LAN, lanIp: '198.51.100.21' }, '198.51.100.1'), 'net_changed');
    assert.equal(C.checkLan(c, { ...LAN, cidr: '198.51.100.0/25' }, '198.51.100.1'), 'net_changed');
    assert.equal(C.checkLan(c, LAN, '198.51.100.2'), 'router_changed');
    assert.equal(C.checkLan(c, null, null), 'no_lan');
  });

  it('splitPools: Ausnahmen am Rand, überlappend, alles ausgenommen', () => {
    assert.deepEqual(C.splitPools(10, 20, [[10, 12], [11, 14], 20]), [[15, 19]]);
    assert.deepEqual(C.splitPools(10, 20, [[5, 25]]), []);
    assert.deepEqual(C.splitPools(10, 20, []), [[10, 20]]);
  });
});

describe('dhcp config: Kea-Konfiguration', () => {
  it('raw socket auf genau dieser Schnittstelle/Adresse, memfile, kein Multi-Threading, Klasse KNOWN', () => {
    const k = C.buildKea(C.normalizeDhcp(BASE), { iface: 'eth0', leaseFile: '/gc-dhcp/leases/kea-leases4.csv' }).Dhcp4;
    assert.deepEqual(k['interfaces-config'].interfaces, ['eth0/198.51.100.20']);
    assert.equal(k['interfaces-config']['dhcp-socket-type'], 'raw');
    assert.deepEqual(k['lease-database'], { type: 'memfile', persist: true, name: '/gc-dhcp/leases/kea-leases4.csv', 'lfc-interval': 3600 });
    assert.equal(k['multi-threading']['enable-multi-threading'], false);
    assert.equal(k['match-client-id'], false);
    assert.equal(k['valid-lifetime'], 43200);
    assert.deepEqual(k['client-classes'], [{ name: 'gc_known', test: "member('KNOWN')", 'valid-lifetime': 259200 }]);
    const s = k.subnet4[0];
    assert.equal(s.subnet, '198.51.100.0/24');
    assert.deepEqual(s.pools, [{ pool: '198.51.100.100 - 198.51.100.149' }, { pool: '198.51.100.160 - 198.51.100.199' }]);
    assert.deepEqual(s['option-data'], [{ name: 'routers', data: '198.51.100.1' }, { name: 'domain-name-servers', data: '198.51.100.20' }]);
    assert.deepEqual(s.reservations, [{ 'hw-address': '02:00:00:00:00:51', 'ip-address': '198.51.100.51', hostname: 'fernseher-wohnzimmer' }]);
    assert.equal(k.loggers[0].output_options[0].output, 'stdout');
  });

  it('DNS: router → Heimrouter (nie gemischt), list → wie angegeben', () => {
    const r = C.buildKea(C.normalizeDhcp({ ...BASE, dns: { mode: 'router' } }), { iface: 'eth0', leaseFile: '/x/l.csv' });
    assert.equal(r.Dhcp4.subnet4[0]['option-data'][1].data, '198.51.100.1');
    const l = C.buildKea(C.normalizeDhcp({ ...BASE, dns: { mode: 'list', servers: ['198.51.100.53', '192.0.2.53'] } }), { iface: 'eth0', leaseFile: '/x/l.csv' });
    assert.equal(l.Dhcp4.subnet4[0]['option-data'][1].data, '198.51.100.53, 192.0.2.53');
  });

  it('wirft bei ungültiger Schnittstelle oder relativem Pfad', () => {
    const c = C.normalizeDhcp(BASE);
    assert.throws(() => C.buildKea(c, { iface: 'eth0;rm', leaseFile: '/x' }));
    assert.throws(() => C.buildKea(c, { iface: 'eth0', leaseFile: 'x.csv' }));
  });
});

describe('dhcp leases: Kea-Lease-Datei', () => {
  const head = 'address,hwaddr,client_id,valid_lifetime,expire,subnet_id,fqdn_fwd,fqdn_rev,hostname,state,user_context,pool_id\n';
  it('letzte Zeile je Adresse gilt, abgelaufene und abgelehnte fallen weg, Kommas im Namen', () => {
    const now = 2_000_000_000_000;
    const exp = (s) => String(Math.floor(now / 1000) + s);
    const files = {
      '/l.csv.1': head + `198.51.100.101,02:00:00:00:00:01,,43200,${exp(100)},1,0,0,alt,0,,0\n`,
      '/l.csv': head + `198.51.100.101,02:00:00:00:00:01,,43200,${exp(40000)},1,0,0,neu&#x2c;x,0,,0\n`
        + `198.51.100.102,02:00:00:00:00:02,,43200,${exp(-5)},1,0,0,,0,,0\n`
        + `198.51.100.103,02:00:00:00:00:03,,43200,${exp(500)},1,0,0,,1,,0\n`
        + `198.51.100.51,02:00:00:00:00:51,,259200,${exp(259000)},1,0,0,tv,0,,0\n`,
    };
    const l = readLeases('/l.csv', { now, read: (f) => { if (!files[f]) throw new Error('ENOENT'); return files[f]; } });
    assert.deepEqual(l.map((x) => x.ip), ['198.51.100.51', '198.51.100.101']);
    assert.equal(l[1].hostname, 'neu,x');
    assert.equal(l[0].cltt, (Number(exp(259000)) - 259200) * 1000);
  });

  it('ohne Kopfzeile: nichts', () => {
    assert.equal(parseCsv('198.51.100.1,02:00:00:00:00:01\n').size, 0);
  });
});

describe('dhcpWire: DHCPDISCOVER des Wächters', () => {
  it('Broadcast-Bit, eigene MAC, Typ DISCOVER; parseReply nimmt keine Anfragen', () => {
    const b = buildDiscover({ xid: 0x1234, mac: '02:00:00:00:00:20' });
    assert.equal(b.length, 300);
    assert.equal(b[0], 1);
    assert.equal(b.readUInt16BE(10), 0x8000);
    assert.equal(b.subarray(28, 34).toString('hex'), '020000000020');
    assert.equal(b.readUInt32BE(236), MAGIC);
    assert.deepEqual([...b.subarray(240, 243)], [53, 1, 1]);
    assert.equal(parseReply(b), null);
  });
});
