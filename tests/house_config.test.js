'use strict';

// Haus-Failover (docs/house-failover.md): Eingabe prüfen (features.house), Argumente für ip/iptables/conntrack,
// keepalived.conf und Skripte, Kea-Optionen der ausgewählten Geräte (features.dhcp.house), DNS „nur IPv4“.
// Adressen nur aus RFC 5737.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeHouse } = require('../src/house/config');
const N = require('../src/house/net');
const C = require('../src/dhcp/config');
const { normalizeDns } = require('../src/dns/config');

const BASE = { enabled: true, mode: 'on', gen: 3, vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: ['198.51.100.21'], auth: 'Abc12345', router: '198.51.100.1', devices: ['198.51.100.50', '198.51.100.51'] };

describe('features.house prüfen', () => {
  it('fehlt / aus → aus, ohne Problem', () => {
    assert.deepEqual(normalizeHouse(undefined), { enabled: false, mode: 'off', gen: 0, problem: null });
    assert.equal(normalizeHouse({ ...BASE, enabled: false }).enabled, false);
  });
  it('gültig → Werte mit Standards für den Topf „Geräte“', () => {
    const c = normalizeHouse(BASE);
    assert.equal(c.enabled, true);
    assert.equal(c.network, '198.51.100.0');
    assert.deepEqual([c.limitMb, c.dayLimitMb, c.rateKbit], [2048, 300, 2048]);
    assert.deepEqual(c.devices, ['198.51.100.50', '198.51.100.51']);
    assert.equal(normalizeHouse({ ...BASE, mode: 'drain' }).mode, 'drain');
  });
  it('kaputte Werte → aus mit Grund', () => {
    assert.equal(normalizeHouse({ ...BASE, vip: '198.51.100.0' }).problem, 'bad_vip');
    assert.equal(normalizeHouse({ ...BASE, vip: '198.51.100.255' }).problem, 'bad_vip');
    assert.equal(normalizeHouse({ ...BASE, router: '192.0.2.1' }).problem, 'bad_router');
    assert.equal(normalizeHouse({ ...BASE, router: BASE.vip }).problem, 'bad_router');
    assert.equal(normalizeHouse({ ...BASE, vrid: 0 }).problem, 'bad_vrid');
    assert.equal(normalizeHouse({ ...BASE, priority: 255 }).problem, 'bad_priority');
    assert.equal(normalizeHouse({ ...BASE, auth: 'kurz' }).problem, 'bad_auth');
    assert.equal(normalizeHouse({ ...BASE, auth: 'Abc 1234' }).problem, 'bad_auth');
    assert.equal(normalizeHouse({ ...BASE, prefix: 8 }).problem, 'bad_prefix');
  });
  it('Partner und Geräte: nur im Heimnetz, ohne Router-Adresse/Heimrouter, ohne Doppelte, begrenzt', () => {
    const c = normalizeHouse({ ...BASE, peers: ['198.51.100.21', '198.51.100.21', '192.0.2.5', BASE.vip, 'x'], devices: ['198.51.100.50', '198.51.100.50', '198.51.100.21', BASE.router, '203.0.113.9', 5] });
    assert.deepEqual(c.peers, ['198.51.100.21']);
    assert.deepEqual(c.devices, ['198.51.100.50']);
    const many = normalizeHouse({ ...BASE, devices: Array.from({ length: 100 }, (_, i) => `198.51.100.${100 + i}`) });
    assert.equal(many.devices.length, 64);
  });
});

describe('Argumente für ip, iptables, conntrack', () => {
  it('Tabelle „haus“ über den Ersatzrouter mit der zweiten Adresse der Notleitung', () => {
    const r = N.tableRoutes({ backupRouter: '192.0.2.1', backupAddress: '192.0.2.254', backupPrefix: 24, iface: 'eth0' });
    assert.deepEqual(r[0], ['-4', 'route', 'replace', '192.0.2.0/24', 'dev', 'eth0', 'src', '192.0.2.254', 'table', String(N.TABLE)]);
    assert.deepEqual(r[1].slice(0, 6), ['-4', 'route', 'replace', 'default', 'via', '192.0.2.1']);
  });
  it('Regeln: zuerst main ohne Default (Heimnetz, Tunnel bleiben), dann die Tabelle – nur für das Gerät, nur weitergeleitet', () => {
    assert.deepEqual(N.ruleMainArgs('add', '198.51.100.50', 'eth0'), ['-4', 'rule', 'add', 'from', '198.51.100.50/32', 'iif', 'eth0', 'lookup', 'main', 'suppress_prefixlength', '0', 'priority', String(N.PRIO_MAIN)]);
    assert.deepEqual(N.ruleHouseArgs('add', '198.51.100.50', 'eth0'), ['-4', 'rule', 'add', 'from', '198.51.100.50/32', 'iif', 'eth0', 'lookup', String(N.TABLE), 'priority', String(N.PRIO_HOUSE)]);
    assert.ok(N.PRIO_MAIN < N.PRIO_HOUSE);
    assert.throws(() => N.ruleHouseArgs('add', '198.51.100.50; rm', 'eth0'));
    assert.throws(() => N.ruleHouseArgs('add', '198.51.100.50', 'eth0 x'));
  });
  it('Weiterleiten: normal ACCEPT nur vom Gerät, im Notbetrieb beide Richtungen über GC_HOUSE_LTE', () => {
    assert.deepEqual(N.fwdRules('lan', ['198.51.100.50'], 'eth0'), [['-w', '-t', 'filter', '-A', 'GC_HOUSE_FWD', '-i', 'eth0', '-o', 'eth0', '-s', '198.51.100.50/32', '-j', 'ACCEPT']]);
    const lte = N.fwdRules('lte', ['198.51.100.50'], 'eth0');
    assert.equal(lte.length, 2);
    assert.ok(lte.every((a) => a.at(-1) === 'GC_HOUSE_LTE'));
    assert.ok(lte.some((a) => a.includes('-d')));
  });
  it('NAT nur nach außen, nie ins Heimnetz', () => {
    const n = N.natRules({ devices: ['198.51.100.50'], iface: 'eth0', network: '198.51.100.0', prefix: 24 });
    assert.deepEqual(n[0], ['-w', '-t', 'nat', '-A', 'GC_HOUSE_NAT', '-s', '198.51.100.50/32', '-o', 'eth0', '!', '-d', '198.51.100.0/24', '-j', 'MASQUERADE']);
  });
  it('GC_HOUSE_LTE: Sperre zuerst, Zähler je Gerät und Richtung, ACCEPT; Drosselung als eigene Regeln', () => {
    const open = N.lteRules({ devices: ['198.51.100.50'], exhausted: false });
    assert.equal(open.length, 3);
    assert.equal(open.at(-1).at(-1), 'ACCEPT');
    const shut = N.lteRules({ devices: ['198.51.100.50'], exhausted: true });
    assert.deepEqual(shut[0], ['-w', '-t', 'filter', '-A', 'GC_HOUSE_LTE', '-j', 'DROP']);
    const th = N.throttleRules({ network: '198.51.100.0', prefix: 24, rateKbit: 2048 });
    assert.equal(th.length, 2);
    assert.ok(th.every((a) => a.includes('hashlimit') && a.includes('250kb/s')));
    assert.deepEqual(N.throttleRules({ network: '198.51.100.0', prefix: 24, rateKbit: 0 }), []);
    assert.equal(N.rateOf(8), '1kb/s');
  });
  it('ICMP-Redirects auf der LAN-Schnittstelle verwerfen', () => {
    assert.deepEqual(N.outRules('eth0')[0], ['-w', '-t', 'filter', '-A', 'GC_HOUSE_OUT', '-o', 'eth0', '-p', 'icmp', '--icmp-type', 'redirect', '-j', 'DROP']);
  });
  it('Sprünge an Platz 1 der eingebauten Ketten (FORWARD, OUTPUT, POSTROUTING)', () => {
    assert.deepEqual(N.JUMPS.map((j) => `${j.table}/${j.from}`), ['filter/FORWARD', 'filter/OUTPUT', 'nat/POSTROUTING']);
    assert.deepEqual(N.jumpArgs('-I', N.JUMPS[0]), ['-w', '-t', 'filter', '-I', 'FORWARD', '1', '-j', 'GC_HOUSE_FWD']);
    assert.deepEqual(N.jumpArgs('-D', N.JUMPS[2]), ['-w', '-t', 'nat', '-D', 'POSTROUTING', '-j', 'GC_HOUSE_NAT']);
  });
  it('Zähler aus iptables -nvxL lesen (Regeln ohne Ziel)', () => {
    const text = [
      'Chain GC_HOUSE_LTE (2 references)',
      '    pkts      bytes target     prot opt in     out     source               destination',
      '       3      900 DROP       all  --  *      *       198.51.100.0/24      0.0.0.0/0            limit: above 250kb/s',
      '      10     1200            all  --  *      *       198.51.100.50        0.0.0.0/0',
      '      12    34000            all  --  *      *       0.0.0.0/0            198.51.100.50',
      '       1       60            all  --  *      *       198.51.100.51        0.0.0.0/0',
      '      23    35260 ACCEPT     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
    ].join('\n');
    const r = N.parseLteBytes(text, ['198.51.100.50', '198.51.100.51']);
    assert.deepEqual(r, { per: { '198.51.100.50': 35200, '198.51.100.51': 60 }, total: 35260 });
  });
  it('Conntrack: Verbindungen des Geräts in beide Richtungen', () => {
    assert.deepEqual(N.conntrackArgs('198.51.100.50'), [['-D', '-s', '198.51.100.50'], ['-D', '-d', '198.51.100.50']]);
  });
});

describe('keepalived', () => {
  const conf = N.keepalivedConf({ iface: 'eth0', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: ['198.51.100.21'], auth: 'Abc12345', runDir: '/run/gc-house' });
  it('eine Instanz: BACKUP, nopreempt, advert_int 1, Unicast mit Quellprüfung, Kennwort, Prüf- und Meldeskript', () => {
    for (const want of ['vrrp_instance GC_HOUSE {', 'state BACKUP', 'interface eth0', 'virtual_router_id 42', 'priority 150', 'advert_int 1', 'nopreempt',
      'unicast_src_ip 198.51.100.20', '        198.51.100.21', 'check_unicast_src', 'auth_type PASS', 'auth_pass Abc12345',
      '198.51.100.10/24 dev eth0', 'script "/run/gc-house/check.sh"', 'notify "/run/gc-house/notify.sh"', 'enable_script_security']) {
      assert.ok(conf.includes(want), want);
    }
  });
  it('ein Gateway allein: ohne Unicast-Block', () => {
    const one = N.keepalivedConf({ iface: 'eth0', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: [], auth: 'Abc12345', runDir: '/run/gc-house' });
    assert.equal(one.includes('unicast'), false);
  });
  it('lässt nichts Fremdes in die Datei', () => {
    assert.throws(() => N.keepalivedConf({ iface: 'eth0\n}', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: [], auth: 'Abc12345', runDir: '/run/gc-house' }));
    assert.throws(() => N.keepalivedConf({ iface: 'eth0', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: [], auth: 'a"b}c{d;', runDir: '/run/gc-house' }));
    assert.throws(() => N.keepalivedConf({ iface: 'eth0', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 42, priority: 150, peers: [], auth: 'Abc12345', runDir: '/run/../etc' }));
    assert.throws(() => N.keepalivedConf({ iface: 'eth0', lanIp: '198.51.100.20', vip: '198.51.100.10', prefix: 24, vrid: 300, priority: 150, peers: [], auth: 'Abc12345', runDir: '/run/gc-house' }));
  });
  it('Skripte: bereit nur mit frischem „ok“; Meldeskript schreibt den Zustand', () => {
    const c = N.checkScript('/run/gc-house');
    assert.ok(c.includes('= ok ] || exit 1') && c.includes('-lt 30'));
    const n = N.notifyScript('/run/gc-house');
    assert.ok(n.includes('MASTER|BACKUP|FAULT|STOP') && n.includes('/run/gc-house/state'));
    assert.deepEqual(N.parseState('MASTER 1765400000\n'), { state: 'MASTER', at: 1765400000000 });
    assert.equal(N.parseState('nonsense'), null);
  });
  it('Start: nur VRRP, eigene PID-Dateien (neben dem keepalived von Scan-Egress)', () => {
    const a = N.keepalivedArgs('/run/gc-house');
    assert.ok(a.includes('--vrrp'));
    assert.ok(a.includes('/run/gc-house/keepalived.pid') && a.includes('/run/gc-house/vrrp.pid') && a.includes('/run/gc-house/checkers.pid'));
  });
  it('Router-Adresse auf der Schnittstelle erkennen (keine Teilübereinstimmung)', () => {
    const t = '2: eth0    inet 198.51.100.20/24 brd 198.51.100.255 scope global eth0\n2: eth0    inet 198.51.100.100/24 scope global secondary eth0';
    assert.equal(N.holdsVip(t, '198.51.100.10'), false);
    assert.equal(N.holdsVip(t + '\n2: eth0    inet 198.51.100.10/24 scope global secondary eth0', '198.51.100.10'), true);
  });
});

describe('Kea: ausgewählte Geräte bekommen die Router-Adresse (Option 3) und die DNS-Filter (Option 6)', () => {
  const raw = {
    mode: 'on', gen: 4, subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20', range: { start: '198.51.100.100', end: '198.51.100.199' },
    dns: { mode: 'router' }, reservations: [{ mac: '00:00:5e:00:53:01', ip: '198.51.100.50', name: 'Türgong' }, { mac: '00:00:5e:00:53:02', ip: '198.51.100.51', name: 'Fernseher' }],
    house: { router: '198.51.100.10', dns: ['198.51.100.20', '198.51.100.21'], devices: [{ mac: '00:00:5e:00:53:01', ip: '198.51.100.99' }, { mac: '00:00:5e:00:53:03', ip: '198.51.100.52' }] },
  };
  const env = { iface: 'eth0', leaseFile: '/gc-dhcp/leases/kea-leases4.csv' };
  it('Reservierung behält ihre Adresse und bekommt die Optionen; ein Gerät ohne Reservierung bekommt eine', () => {
    const cfg = C.normalizeDhcp(raw);
    assert.deepEqual(cfg.house.devices, [{ mac: '00:00:5e:00:53:01', ip: '198.51.100.50', reserved: true }, { mac: '00:00:5e:00:53:03', ip: '198.51.100.52', reserved: false }]);
    const k = C.buildKea(cfg, env).Dhcp4;
    const res = k.subnet4[0].reservations;
    const gong = res.find((r) => r['hw-address'] === '00:00:5e:00:53:01');
    assert.deepEqual(gong['option-data'], [{ name: 'routers', data: '198.51.100.10' }, { name: 'domain-name-servers', data: '198.51.100.20, 198.51.100.21' }]);
    const tv = res.find((r) => r['hw-address'] === '00:00:5e:00:53:02');
    assert.equal(tv['option-data'], undefined, 'alle anderen: Heimrouter aus dem Subnetz');
    const cam = res.find((r) => r['hw-address'] === '00:00:5e:00:53:03');
    assert.equal(cam['ip-address'], '198.51.100.52');
    assert.equal(k.subnet4[0]['option-data'][0].data, '198.51.100.1');
  });
  it('die Router-Adresse liegt nie im Pool', () => {
    const cfg = C.normalizeDhcp({ ...raw, range: { start: '198.51.100.2', end: '198.51.100.30' } });
    const inPool = cfg.pools.some(([s, e]) => { const n = (ip) => Number(ip.split('.')[3]); return n(s) <= 10 && n(e) >= 10; });
    assert.equal(inPool, false);
  });
  it('ungültiger Haus-Teil (Router-Adresse = eigene/Heimrouter/reserviert, außerhalb) → ohne Haus-Teil, DHCP bleibt', () => {
    for (const vip of ['198.51.100.20', '198.51.100.1', '198.51.100.51', '192.0.2.10', 'x']) {
      const cfg = C.normalizeDhcp({ ...raw, house: { ...raw.house, router: vip } });
      assert.equal(cfg.mode, 'on');
      assert.equal(cfg.house, null, vip);
    }
  });
  it('Gerät ohne Reservierung mit belegter Adresse wird verworfen', () => {
    const cfg = C.normalizeDhcp({ ...raw, house: { ...raw.house, devices: [{ mac: '00:00:5e:00:53:09', ip: '198.51.100.51' }] } });
    assert.deepEqual(cfg.house.devices, []);
  });
  it('mit Ausfallschutz: Partner-Adressen sind keine Router-Adresse; gleiche Konfiguration auf beiden', () => {
    const ha = { role: 'primary', port: 8647, pending: true, peers: [{ name: 'gc-1', ip: '198.51.100.20', role: 'primary', cert: null }, { name: 'gc-2', ip: '198.51.100.21', role: 'standby', cert: null }] };
    const a = C.normalizeDhcp({ ...raw, ha });
    assert.equal(a.house.router, '198.51.100.10');
    const b = C.normalizeDhcp({ ...raw, self: '198.51.100.21', ha: { ...ha, role: 'standby' } });
    assert.deepEqual(C.buildKea(a, env).Dhcp4.subnet4[0].reservations, C.buildKea(b, env).Dhcp4.subnet4[0].reservations);
    assert.equal(C.normalizeDhcp({ ...raw, ha, house: { ...raw.house, router: '198.51.100.21' } }).house, null);
  });
  it('ohne Haus-Teil: genau die Konfiguration aus Schritt 3/4', () => {
    const { house, ...plain } = raw;
    const k = C.buildKea(C.normalizeDhcp(plain), env).Dhcp4;
    assert.ok(k.subnet4[0].reservations.every((r) => !r['option-data']));
    assert.equal(house.router, '198.51.100.10');
  });
});

describe('DNS-Filter „nur IPv4“', () => {
  it('features.dns.ipv4Only: MACs geprüft und begrenzt', () => {
    const d = normalizeDns({ enabled: true, ipv4Only: ['00:00:5E:00:53:01', 'kaputt', '00:00:5e:00:53:01'] });
    assert.deepEqual(d.ipv4Only, ['00:00:5e:00:53:01']);
    assert.deepEqual(normalizeDns({ enabled: true }).ipv4Only, []);
  });
});
