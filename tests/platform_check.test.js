'use strict';
// Selbsttest „Was dieses Gateway kann“ (docs/platform-check.md): jede Probe mit nachgebauten
// Befehlen (`ip`, `iptables`, `nft`, `keepalived`, `kea-dhcp4`), nachgebauten Sockets und
// Systemdateien. Kern jeder Prüfung: Danach ist NICHTS mehr am (nachgebauten) Netz – auch nach
// Fehler, Zeitüberschreitung und Abbruch. Alle Adressen aus den Dokumentationsbereichen (RFC 5737).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runGuarded } = require('../src/platform/guard');
const P = require('../src/platform/probes');
const S = require('../src/platform/sys');
const { buildInform, parseReply, MAGIC } = require('../src/platform/dhcpWire');
const { PlatformCheck, parseSkip } = require('../src/platform/selftest');
const uplinkPlatform = require('../src/uplink/platform');

const LAN = { iface: 'eth0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24' };
const HOME_ROUTER = '198.51.100.1';
const OTHER_DHCP = '198.51.100.77';
const MAC = '02:00:00:00:00:20';

// ─── nachgebautes Netz ──────────────────────────────────────────────────

function fakeNet(opt = {}) {
  const st = { rules: new Set(), routes: new Set(), addrs: new Set(), natChains: new Map(), nftTables: new Set(), calls: [] };
  const ok = (stdout = '') => ({ ok: true, stdout, stderr: '', code: 0 });
  const bad = (stderr) => ({ ok: false, stdout: '', stderr, code: 1 });
  async function exec(bin, args) {
    const line = `${bin} ${args.join(' ')}`;
    st.calls.push(line);
    if (opt.hang && opt.hang.test(line)) await new Promise((r) => setTimeout(r, opt.hangMs || 50));
    if (opt.fail && opt.fail[bin] && opt.fail[bin].re.test(line)) return bad(opt.fail[bin].err);
    if (opt.missing && opt.missing.includes(bin)) return bad(`spawn ${bin} ENOENT`);
    if (bin === 'ip') {
      if (args[1] === 'rule') {
        const key = args.slice(3).join(' ');
        if (args[2] === 'add') { st.rules.add(key); return ok(); }
        if (args[2] === 'del') return st.rules.delete(key) ? ok() : bad('RTNETLINK answers: No such file or directory');
      }
      if (args[1] === 'route') {
        const key = args.slice(3).join(' ');
        if (args[2] === 'add') { if (st.routes.has(key)) return bad('RTNETLINK answers: File exists'); st.routes.add(key); return ok(); }
        if (args[2] === 'del') return st.routes.delete(key) ? ok() : bad('RTNETLINK answers: No such process');
      }
      if (args[1] === 'addr' || args[2] === 'addr') {
        if (args.includes('show')) return ok([...st.addrs].map((a) => `2: eth0    inet ${a} scope host eth0`).join('\n'));
        const a = args[3];
        if (args[2] === 'add') { st.addrs.add(a); return ok(); }
        if (args[2] === 'del') return st.addrs.delete(a) ? ok() : bad('RTNETLINK answers: Cannot assign requested address');
      }
      if (args.includes('link')) return ok(`2: eth0: <${opt.linkFlags || 'BROADCAST,MULTICAST,UP,LOWER_UP'}> mtu 1500 qdisc fq state UP`);
      return ok();
    }
    if (bin === 'iptables') {
      if (args[0] === '-V') return ok(opt.iptVersion || 'iptables v1.8.10 (legacy)\n');
      if (args.includes('FORWARD') && args.includes('-L')) return ok(`Chain FORWARD (policy ${opt.forwardPolicy || 'ACCEPT'})\n`);
      if (args.includes('-L')) return ok('Chain OUTPUT (policy ACCEPT)\n');
      const t = args.includes('-t') ? args[args.indexOf('-t') + 1] : 'filter';
      if (t === 'nat') {
        const chain = args[args.indexOf('-t') + 3];
        const verb = args[args.indexOf('-t') + 2];
        if (verb === '-N') { if (st.natChains.has(chain)) return bad(`iptables: Chain already exists.`); st.natChains.set(chain, []); return ok(); }
        if (verb === '-A') { if (!st.natChains.has(chain)) return bad('iptables: No chain/target/match by that name.'); st.natChains.get(chain).push(line); return ok(); }
        if (verb === '-F') { if (!st.natChains.has(chain)) return bad('iptables: No chain/target/match by that name.'); st.natChains.set(chain, []); return ok(); }
        if (verb === '-X') {
          if (!st.natChains.has(chain)) return bad('iptables: No chain/target/match by that name.');
          if (st.natChains.get(chain).length) return bad('iptables: Directory not empty.');
          st.natChains.delete(chain); return ok();
        }
      }
      return ok();
    }
    if (bin === 'nft') {
      if (args[0] === '--version') return ok('nftables v1.1.1');
      if (args[0] === 'add' && args[1] === 'table') { st.nftTables.add(args[3]); return ok(); }
      if (args[0] === 'delete' && args[1] === 'table') return st.nftTables.delete(args[3]) ? ok() : bad('Error: No such file or directory');
      if (args[0] === 'add') return st.nftTables.has(args[3]) ? ok() : bad('Error: No such file or directory');
      if (args[0] === 'list' && args[2] === 'ip' && args[3] === 'nat') return opt.nftNat ? ok('table ip nat {\n}') : bad('Error: No such file or directory');
      if (args[0] === 'list') return opt.nftForward ? ok(opt.nftForward) : bad('Error: No such file or directory');
      return ok();
    }
    if (bin === 'keepalived') return ok('Keepalived v2.3.1\n');
    if (bin === 'kea-dhcp4') return opt.kea ? ok('2.6.2\n') : bad('spawn kea-dhcp4 ENOENT');
    if (bin === 'wg') return ok('51820\n');
    return ok();
  }
  const clean = () => st.rules.size === 0 && st.routes.size === 0 && st.addrs.size === 0 && st.natChains.size === 0 && st.nftTables.size === 0;
  return { exec, st, clean };
}

class FakeSock extends EventEmitter {
  constructor(world) {
    super();
    this.world = world;
    this.closed = false;
    this.bound = null;
    this.groups = [];
    world.sockets.push(this);
  }
  bind({ port }) {
    const err = this.world.bindErr && this.world.bindErr[port];
    setImmediate(() => {
      if (err) { const e = new Error(err); e.code = err; this.emit('error', e); return; }
      this.bound = port; this.world.bound.add(port); this.emit('listening');
    });
  }
  setBroadcast() { if (this.world.noBroadcast) throw new Error('EACCES'); }
  addMembership(g) { if (this.world.noMulticast) throw new Error('ENODEV'); this.groups.push(g); }
  dropMembership(g) { this.groups = this.groups.filter((x) => x !== g); }
  send(buf, port, addr, cb) {
    this.world.sent.push({ buf: Buffer.from(buf), port, addr });
    setImmediate(() => cb && cb(null));
    for (const r of this.world.replies || []) {
      setTimeout(() => { if (!this.closed) this.emit('message', r.make(buf), { address: r.from, port: 67 }); }, 5);
    }
  }
  close(cb) { if (!this.closed) { this.closed = true; this.world.bound.delete(this.bound); } if (cb) setImmediate(cb); }
}

function reply({ xid, type = 5, serverId }) {
  const b = Buffer.alloc(300);
  b[0] = 2; b[1] = 1; b[2] = 6;
  b.writeUInt32BE(xid >>> 0, 4);
  b.writeUInt32BE(MAGIC, 236);
  let o = 240;
  b[o++] = 53; b[o++] = 1; b[o++] = type;
  if (serverId) { b[o++] = 54; b[o++] = 4; serverId.split('.').forEach((x) => { b[o++] = Number(x); }); }
  b[o] = 255;
  return b;
}

function fakeSys(o = {}) {
  const world = { sockets: [], bound: new Set(), sent: [], replies: o.replies || [], bindErr: o.bindErr || null, noBroadcast: !!o.noBroadcast, noMulticast: !!o.noMulticast };
  const files = {
    '/proc/sys/net/ipv4/ip_forward': o.forward === undefined ? '1\n' : o.forward,
    '/proc/net/ip_tables_names': o.tables === undefined ? 'nat\nfilter\n' : o.tables,
    ...(o.files || {}),
  };
  const sys = {
    caps: () => (o.caps === undefined ? { netBindService: true, netAdmin: true, netRaw: true } : o.caps),
    readText: (f) => (Object.prototype.hasOwnProperty.call(files, f) ? files[f] : null),
    writable: () => !!o.forwardWritable,
    udpPortBound: (port) => (o.busyPorts || []).includes(port),
    macOf: () => (o.noMac ? null : MAC),
    arpMac: (ip) => (ip === OTHER_DHCP ? '02:aa:bb:00:00:01' : null),
    linkFlags: S.linkFlags,
    hostKind: () => o.hostKind || null,
    udpSocket: () => new FakeSock(world),
  };
  return { sys, world, openSockets: () => world.sockets.filter((s) => !s.closed).length };
}

const guarded = (probe, env, net, opts = {}) => runGuarded((ctx) => probe(ctx, env), { exec: net.exec, timeoutMs: opts.timeoutMs || 10_000, signal: opts.signal || null });

// ─── guard ──────────────────────────────────────────────────────────────

describe('platform guard: räumt immer auf', () => {
  const change = (ctx, n) => ctx.change('ip', ['-4', 'rule', 'add', 'from', `192.0.2.${n}/32`, 'lookup', '7399'], 'ip', ['-4', 'rule', 'del', 'from', `192.0.2.${n}/32`, 'lookup', '7399']);

  it('nach Erfolg: Rückbau in umgekehrter Reihenfolge', async () => {
    const net = fakeNet();
    const r = await runGuarded(async (ctx) => { await change(ctx, 1); await change(ctx, 2); return { ok: true, reason: null }; }, { exec: net.exec });
    assert.equal(r.ok, true);
    assert.ok(net.clean());
    const dels = net.st.calls.filter((c) => c.includes('rule del'));
    assert.deepEqual(dels.map((c) => c.split(' ')[5]), ['192.0.2.2/32', '192.0.2.1/32']);
  });

  it('wenn die Probe wirft: Ergebnis „nicht prüfbar“, alles zurück', async () => {
    const net = fakeNet();
    const r = await runGuarded(async (ctx) => { await change(ctx, 1); throw new Error('kaputt'); }, { exec: net.exec });
    assert.equal(r.ok, null);
    assert.equal(r.reason, 'error');
    assert.ok(net.clean());
  });

  it('bei Zeitüberschreitung mitten in einer Änderung: wartet auf den Befehl und nimmt ihn zurück', async () => {
    const net = fakeNet({ hang: /192\.0\.2\.2\//, hangMs: 120 });
    let after = false;
    const r = await runGuarded(async (ctx) => {
      await change(ctx, 1);
      await change(ctx, 2);          // hängt länger als die Zeitgrenze
      after = true;
      await change(ctx, 3);          // darf nie laufen
      return { ok: true };
    }, { exec: net.exec, timeoutMs: 40 });
    assert.equal(r.ok, null);
    assert.equal(r.reason, 'timeout');
    assert.ok(net.clean(), 'auch die hängende Regel ist zurückgenommen');
    await new Promise((res) => setTimeout(res, 20));
    assert.ok(!net.st.calls.some((c) => c.includes('192.0.2.3/')), 'nach dem Abbruch keine neue Änderung');
    assert.equal(after, true);
    assert.ok(net.clean());
  });

  it('Abbruch von außen (Beenden des Gateways): „nicht prüfbar“, alles zurück', async () => {
    const net = fakeNet();
    const ac = new AbortController();
    const p = runGuarded(async (ctx) => { await change(ctx, 1); await ctx.sleep(10_000); return { ok: true }; }, { exec: net.exec, signal: ac.signal, timeoutMs: 20_000 });
    setTimeout(() => ac.abort(), 20);
    const r = await p;
    assert.deepEqual([r.ok, r.reason], [null, 'aborted']);
    assert.ok(net.clean());
  });

  it('schon abgebrochen: keine einzige Änderung', async () => {
    const net = fakeNet();
    const ac = new AbortController();
    ac.abort();
    const r = await runGuarded(async (ctx) => { await change(ctx, 1); return { ok: true }; }, { exec: net.exec, signal: ac.signal });
    assert.equal(r.ok, null);
    assert.equal(net.st.calls.filter((c) => c.includes('add')).length, 0);
  });

  it('Sockets werden vor dem Rückbau geschlossen – auch bei Fehler', async () => {
    const net = fakeNet();
    const order = [];
    await runGuarded(async (ctx) => {
      ctx.onCleanup(() => order.push('close'));
      await ctx.change('ip', ['-4', 'rule', 'add', 'x'], 'ip', ['-4', 'rule', 'del', 'x']);
      throw new Error('x');
    }, { exec: async (b, a) => { if (a.includes('del')) order.push('undo'); return net.exec(b, a); } });
    assert.deepEqual(order, ['close', 'undo']);
  });

  it('ein werfendes exec bricht den Rückbau nicht ab', async () => {
    let n = 0;
    const r = await runGuarded(async (ctx) => {
      await ctx.change('a', ['1'], 'u', ['1']);
      await ctx.change('a', ['2'], 'u', ['2']);
      return { ok: true };
    }, { exec: async (b) => { if (b === 'u') { n += 1; throw new Error('weg'); } return { ok: true }; } });
    assert.equal(r.ok, true);
    assert.equal(n, 2);
  });
});

// ─── routing ────────────────────────────────────────────────────────────

describe('platform probe routing', () => {
  it('geht: ip_forward an, Prüfregel + Prüfroute, MASQUERADE in der Prüfkette (legacy) – danach nichts mehr da', async () => {
    const net = fakeNet();
    const { sys } = fakeSys();
    const r = await guarded(P.routing, { sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.equal(r.backend, 'legacy');
    assert.equal(r.forward, 'on');
    assert.equal(r.policy, true);
    assert.ok(net.st.calls.some((c) => c.includes(`rule add from ${P.PROBE_SRC} lookup ${P.PROBE_TABLE}`)));
    assert.ok(net.st.calls.some((c) => c.includes(`-t nat -A ${P.NAT_CHAIN}`) && c.includes('MASQUERADE')));
    // die Prüfkette wird nie angesprungen
    assert.ok(!net.st.calls.some((c) => /POSTROUTING/.test(c)));
    assert.ok(net.clean());
    // Reihenfolge des Rückbaus: erst leeren, dann löschen
    const f = net.st.calls.indexOf(`iptables -w -t nat -F ${P.NAT_CHAIN}`);
    const x = net.st.calls.indexOf(`iptables -w -t nat -X ${P.NAT_CHAIN}`);
    assert.ok(f > 0 && x > f);
  });

  it('iptables mit nf_tables-Backend und vorhandener Tabelle ip nat: backend nft, Prüfkette darin', async () => {
    const net = fakeNet({ iptVersion: 'iptables v1.8.9 (nf_tables)', nftNat: true });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.backend, 'nft');
    assert.ok(net.st.calls.some((c) => c.includes(`-t nat -N ${P.NAT_CHAIN}`)));
    assert.ok(net.clean());
  });

  it('nf_tables-Backend ohne Tabelle ip nat: legt sie nicht an, prüft in der eigenen nft-Prüftabelle', async () => {
    const net = fakeNet({ iptVersion: 'iptables v1.8.9 (nf_tables)', nftNat: false });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.equal(r.backend, 'nft');
    assert.ok(r.hints.includes('nat_not_loaded'));
    assert.ok(!net.st.calls.some((c) => c.startsWith('iptables') && c.includes('-t nat')), 'kein iptables -t nat (würde die Tabelle anlegen)');
    assert.ok(!net.st.calls.some((c) => c.startsWith('iptables') && c.includes('FORWARD')), 'kein iptables -L (würde filter anlegen)');
    assert.ok(net.clean());
  });

  it('legacy ohne geladene nat-Tabelle und ohne nft: nicht prüfbar statt Modul zu laden', async () => {
    const net = fakeNet({ missing: ['nft'] });
    const r = await guarded(P.routing, { sys: fakeSys({ tables: 'filter\n' }).sys, lan: LAN }, net);
    assert.deepEqual([r.ok, r.reason], [null, 'nat_not_loaded']);
    assert.ok(!net.st.calls.some((c) => c.includes('-t nat')));
    assert.ok(net.clean());
  });

  it('ohne nat-Tabelle im Kernel, aber mit nft: Rückfall auf nft, beide Prüfteile weg', async () => {
    const net = fakeNet({ fail: { iptables: { re: /-t nat -N/, err: "iptables v1.8.10 (legacy): can't initialize iptables table `nat': Table does not exist (do you need to insmod?)" } } });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.equal(r.backend, 'nft');
    assert.ok(net.st.calls.some((c) => c.startsWith('nft add rule ip gc_probe probe') && c.endsWith('masquerade')));
    assert.ok(net.clean());
  });

  it('MASQUERADE fehlt und kein nft: geht nicht (no_masquerade), nichts bleibt', async () => {
    const net = fakeNet({ fail: { iptables: { re: /-j MASQUERADE/, err: "iptables v1.8.10 (legacy): Couldn't load target `MASQUERADE':No such file or directory" } }, missing: ['nft'] });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.deepEqual([r.ok, r.reason], [false, 'no_masquerade']);
    assert.ok(net.clean());
  });

  it('kein Policy-Routing: geht nicht, nichts bleibt', async () => {
    const net = fakeNet({ fail: { ip: { re: /rule add/, err: 'RTNETLINK answers: Operation not supported' } } });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.deepEqual([r.ok, r.reason], [false, 'no_policy_routing']);
    assert.ok(net.clean());
  });

  it('ohne NET_ADMIN: no_permission', async () => {
    const net = fakeNet({ fail: { ip: { re: /rule add/, err: 'RTNETLINK answers: Operation not permitted' } } });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.reason, 'no_permission');
  });

  it('Prüfroute scheitert: die Prüfregel ist trotzdem wieder weg', async () => {
    const net = fakeNet({ fail: { ip: { re: /route add/, err: 'RTNETLINK answers: Operation not permitted' } } });
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.ok, false);
    assert.ok(net.clean());
  });

  it('ip_forward aus und /proc/sys schreibgeschützt (Container): geht nicht (forward_off) – wird nie gesetzt', async () => {
    const net = fakeNet();
    const r = await guarded(P.routing, { sys: fakeSys({ forward: '0\n' }).sys, lan: LAN }, net);
    assert.deepEqual([r.ok, r.reason, r.forward], [false, 'forward_off', 'off_host']);
    assert.ok(!net.st.calls.some((c) => /sysctl|ip_forward/.test(c)));
    assert.ok(net.clean());
  });

  it('ip_forward aus, aber setzbar (nativ): geht, mit Hinweis', async () => {
    const r = await guarded(P.routing, { sys: fakeSys({ forward: '0\n', forwardWritable: true }).sys, lan: LAN }, fakeNet());
    assert.equal(r.ok, true);
    assert.ok(r.hints.includes('forward_off_settable'));
  });

  it('FORWARD mit Policy DROP (Docker, legacy oder nft): Hinweis', async () => {
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, fakeNet({ forwardPolicy: 'DROP' }));
    assert.ok(r.hints.includes('forward_policy_drop'));
    const n = await guarded(P.routing, { sys: fakeSys({ tables: 'nat\n' }).sys, lan: LAN }, fakeNet({ nftForward: 'table ip filter {\n chain FORWARD {\n  type filter hook forward priority filter; policy drop;\n }\n}' }));
    assert.ok(n.hints.includes('forward_policy_drop'));
  });

  it('Reste eines abgebrochenen Laufs (Kette existiert): wird trotzdem geprüft und aufgeräumt', async () => {
    const net = fakeNet();
    net.st.natChains.set(P.NAT_CHAIN, []);
    const r = await guarded(P.routing, { sys: fakeSys().sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.ok(net.clean());
  });
});

// ─── vip ────────────────────────────────────────────────────────────────

describe('platform probe vip', () => {
  it('geht: keepalived, NET_RAW, Prüfadresse (scope host) gesetzt und wieder weg, Multicast-Gruppe verlassen', async () => {
    const net = fakeNet();
    const f = fakeSys();
    const r = await guarded(P.vip, { sys: f.sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.equal(r.multicast, true);
    assert.ok(net.st.calls.includes(`ip -4 addr add ${P.PROBE_ADDR} dev eth0 scope host`));
    assert.ok(net.st.calls.includes(`ip -4 addr del ${P.PROBE_ADDR} dev eth0`));
    assert.ok(net.clean());
    assert.equal(f.openSockets(), 0);
    assert.deepEqual(f.world.sockets[0].groups, []);
    assert.equal(f.world.sent.length, 0, 'sendet nichts (kein VRRP, kein ARP)');
  });

  it('ohne keepalived (nativer Installer): geht nicht, ohne Änderung', async () => {
    const net = fakeNet({ missing: ['keepalived'] });
    const r = await guarded(P.vip, { sys: fakeSys().sys, lan: LAN }, net);
    assert.deepEqual([r.ok, r.reason], [false, 'no_keepalived']);
    assert.ok(!net.st.calls.some((c) => c.includes('addr add')));
  });

  it('ohne NET_RAW: geht nicht (no_net_raw)', async () => {
    const r = await guarded(P.vip, { sys: fakeSys({ caps: { netBindService: true, netAdmin: true, netRaw: false } }).sys, lan: LAN }, fakeNet());
    assert.deepEqual([r.ok, r.reason], [false, 'no_net_raw']);
  });

  it('Adresse nicht setzbar: no_permission', async () => {
    const r = await guarded(P.vip, { sys: fakeSys().sys, lan: LAN }, fakeNet({ fail: { ip: { re: /addr add/, err: 'RTNETLINK answers: Operation not permitted' } } }));
    assert.deepEqual([r.ok, r.reason], [false, 'no_permission']);
  });

  it('ohne Multicast: geht im Unicast-Modus (Hinweis), in LXC mit Hinweis auf den Filter', async () => {
    const f = fakeSys({ noMulticast: true, hostKind: 'lxc' });
    const net = fakeNet();
    const r = await guarded(P.vip, { sys: f.sys, lan: LAN }, net);
    assert.equal(r.ok, true);
    assert.equal(r.multicast, false);
    assert.ok(r.hints.includes('unicast_only'));
    assert.ok(r.hints.includes('filter_lxc'));
    assert.ok(net.clean());
    assert.equal(f.openSockets(), 0);
  });

  it('ohne Heimnetz-Schnittstelle: no_lan', async () => {
    const r = await guarded(P.vip, { sys: fakeSys().sys, lan: null }, fakeNet());
    assert.equal(r.reason, 'no_lan');
  });
});

// ─── dhcp ───────────────────────────────────────────────────────────────

describe('platform probe dhcp', () => {
  it('geht: Port 67 frei und bindbar, Broadcast, NET_RAW; Socket wieder zu, keine Antwort gesendet', async () => {
    const f = fakeSys();
    const r = await guarded(P.dhcp, { sys: f.sys, lan: LAN }, fakeNet());
    assert.equal(r.ok, true);
    assert.equal(r.port67, 'free');
    assert.equal(r.kea, false);
    assert.ok(r.hints.includes('kea_later'));
    assert.equal(f.openSockets(), 0);
    assert.equal(f.world.sent.length, 0);
  });

  it('Kea vorhanden: kein Hinweis „kommt später“', async () => {
    const r = await guarded(P.dhcp, { sys: fakeSys().sys, lan: LAN }, fakeNet({ kea: true }));
    assert.equal(r.kea, true);
    assert.ok(!r.hints.includes('kea_later'));
  });

  it('Port 67 laut Kernel belegt (DHCP-Dienst des Hosts): geht nicht, ohne zu binden', async () => {
    const f = fakeSys({ busyPorts: [67] });
    const r = await guarded(P.dhcp, { sys: f.sys, lan: LAN }, fakeNet());
    assert.deepEqual([r.ok, r.reason, r.port67], [false, 'port_busy', 'busy']);
    assert.equal(f.world.sockets.length, 0);
  });

  it('Binden scheitert mit EADDRINUSE / EACCES', async () => {
    const a = await guarded(P.dhcp, { sys: fakeSys({ bindErr: { 67: 'EADDRINUSE' } }).sys, lan: LAN }, fakeNet());
    assert.equal(a.reason, 'port_busy');
    const f = fakeSys({ bindErr: { 67: 'EACCES' } });
    const b = await guarded(P.dhcp, { sys: f.sys, lan: LAN }, fakeNet());
    assert.equal(b.reason, 'no_bind_permission');
    assert.equal(f.openSockets(), 0);
  });

  it('kein Broadcast auf der Schnittstelle / ohne NET_RAW', async () => {
    const a = await guarded(P.dhcp, { sys: fakeSys().sys, lan: LAN }, fakeNet({ linkFlags: 'MULTICAST,UP,LOWER_UP' }));
    assert.equal(a.reason, 'no_broadcast');
    const b = await guarded(P.dhcp, { sys: fakeSys({ caps: { netBindService: true, netAdmin: true, netRaw: false } }).sys, lan: LAN }, fakeNet());
    assert.equal(b.reason, 'no_net_raw');
  });
});

// ─── wer vergibt heute Adressen ─────────────────────────────────────────

describe('platform probe dhcpServers (DHCPINFORM)', () => {
  it('Heimrouter antwortet: ein INFORM an die Broadcast-Adresse des Heimnetzes, keine Adresse im Ergebnis', async () => {
    const f = fakeSys({ replies: [{ from: HOME_ROUTER, make: (q) => reply({ xid: q.readUInt32BE(4), serverId: HOME_ROUTER }) }] });
    const r = await guarded(P.dhcpServers, { sys: f.sys, lan: LAN, homeRouter: HOME_ROUTER, oui: () => null, waitMs: 100 }, fakeNet());
    assert.equal(r.ok, true);
    assert.deepEqual(r.servers, [{ router: true, vendor: null }]);
    assert.equal(f.world.sent.length, 1);
    const pkt = f.world.sent[0];
    assert.equal(pkt.port, 67);
    assert.equal(pkt.addr, '198.51.100.255');
    assert.equal(pkt.buf[0], 1);
    assert.deepEqual([...pkt.buf.subarray(12, 16)], [198, 51, 100, 20], 'ciaddr = eigene Adresse');
    assert.deepEqual([...pkt.buf.subarray(240, 243)], [53, 1, 8], 'DHCPINFORM, kein DISCOVER');
    assert.ok(!JSON.stringify(r).includes('198.51.100'), 'keine Adresse im Ergebnis');
    assert.equal(f.openSockets(), 0);
  });

  it('ein zweiter Server: Hinweis „mehrere“ mit Hersteller, Router zuerst', async () => {
    const f = fakeSys({ replies: [
      { from: OTHER_DHCP, make: (q) => reply({ xid: q.readUInt32BE(4), serverId: OTHER_DHCP }) },
      { from: HOME_ROUTER, make: (q) => reply({ xid: q.readUInt32BE(4), serverId: HOME_ROUTER }) },
    ] });
    const r = await guarded(P.dhcpServers, { sys: f.sys, lan: LAN, homeRouter: HOME_ROUTER, oui: (mac) => (mac ? 'Beispiel-Hersteller' : null), waitMs: 100 }, fakeNet());
    assert.equal(r.count, 2);
    assert.deepEqual(r.servers, [{ router: true, vendor: null }, { router: false, vendor: 'Beispiel-Hersteller' }]);
    assert.ok(r.hints.includes('several'));
  });

  it('keine Antwort: „geprüft“, Hinweis no_answer', async () => {
    const r = await guarded(P.dhcpServers, { sys: fakeSys().sys, lan: LAN, homeRouter: HOME_ROUTER, waitMs: 100 }, fakeNet());
    assert.equal(r.ok, true);
    assert.deepEqual(r.servers, []);
    assert.ok(r.hints.includes('no_answer'));
  });

  it('Port 68 vom DHCP-Client des Hosts belegt: nicht prüfbar, nichts gesendet, nicht gebunden', async () => {
    const f = fakeSys({ busyPorts: [68] });
    const r = await guarded(P.dhcpServers, { sys: f.sys, lan: LAN, homeRouter: HOME_ROUTER }, fakeNet());
    assert.deepEqual([r.ok, r.reason], [null, 'client_port_busy']);
    assert.equal(f.world.sockets.length, 0);
    assert.equal(f.world.sent.length, 0);
  });

  it('Abbruch während des Wartens: Socket zu, Ergebnis „nicht prüfbar“', async () => {
    const f = fakeSys();
    const ac = new AbortController();
    const p = guarded(P.dhcpServers, { sys: f.sys, lan: LAN, homeRouter: HOME_ROUTER }, fakeNet(), { signal: ac.signal, timeoutMs: 20_000 });
    setTimeout(() => ac.abort(), 30);
    const r = await p;
    assert.deepEqual([r.ok, r.reason], [null, 'aborted']);
    assert.equal(f.openSockets(), 0);
  });

  it('ohne MAC/Heimnetz: nicht prüfbar', async () => {
    const r = await guarded(P.dhcpServers, { sys: fakeSys({ noMac: true }).sys, lan: LAN }, fakeNet());
    assert.deepEqual([r.ok, r.reason], [null, 'no_lan']);
  });
});

// ─── Bausteine ──────────────────────────────────────────────────────────

describe('platform helpers', () => {
  it('dhcpWire: INFORM bauen, Antworten lesen, Anfragen ignorieren', () => {
    const q = buildInform({ xid: 0x01020304, ciaddr: '198.51.100.20', mac: MAC });
    assert.equal(q.length, 300);
    assert.equal(parseReply(q), null, 'eine Anfrage ist keine Antwort');
    assert.deepEqual(parseReply(reply({ xid: 7, serverId: '198.51.100.1' })), { xid: 7, type: 'ack', serverId: '198.51.100.1' });
    assert.equal(parseReply(reply({ xid: 7, type: 3 })), null);
    assert.equal(parseReply(Buffer.alloc(10)), null);
    assert.throws(() => buildInform({ xid: 1, ciaddr: 'x', mac: MAC }));
  });

  it('sys: Rechte, UDP-Tabelle, ARP, Link-Flags', () => {
    assert.deepEqual(S.parseCaps('Name:\tnode\nCapEff:\t00000000000034ff\n'), { netBindService: true, netAdmin: true, netRaw: true });
    assert.deepEqual(S.parseCaps('CapEff:\t0000000000001000\n'), { netBindService: false, netAdmin: true, netRaw: false });
    assert.equal(S.parseCaps('nichts'), null);
    const udp = '  sl  local_address rem_address   st\n   1: 00000000:0043 00000000:0000 07 00000000:00000000\n';
    assert.equal(S.portInTable(udp, 67), true);
    assert.equal(S.portInTable(udp, 68), false);
    const arp = 'IP address       HW type     Flags       HW address            Mask     Device\n198.51.100.77    0x1         0x2         02:aa:bb:00:00:01     *        eth0\n198.51.100.78    0x1         0x0         00:00:00:00:00:00     *        eth0\n';
    assert.equal(S.arpMacIn(arp, '198.51.100.77'), '02:aa:bb:00:00:01');
    assert.equal(S.arpMacIn(arp, '198.51.100.78'), null);
    assert.deepEqual(S.linkFlags('2: eth0: <BROADCAST,MULTICAST,UP> mtu 1500'), ['BROADCAST', 'MULTICAST', 'UP']);
    assert.equal(S.macOf('../etc'), null);
  });

  it('broadcastOf', () => {
    assert.equal(P.broadcastOf('198.51.100.0/24'), '198.51.100.255');
    assert.equal(P.broadcastOf('192.0.2.0/30'), '192.0.2.3');
    assert.equal(P.broadcastOf('kaputt'), null);
  });

  it('leftovers: räumt Prüfteile weg, legt aber nie die nat-Tabelle an', async () => {
    const withNat = fakeNet();
    await P.leftovers(withNat.exec, fakeSys().sys, 'eth0');
    assert.ok(withNat.st.calls.includes(`iptables -w -t nat -X ${P.NAT_CHAIN}`));
    assert.ok(withNat.st.calls.includes(`ip -4 addr del ${P.PROBE_ADDR} dev eth0`));
    const noNat = fakeNet();
    await P.leftovers(noNat.exec, fakeSys({ tables: 'filter\n' }).sys, 'eth0');
    assert.ok(!noNat.st.calls.some((c) => c.includes('-t nat')));
    const nftNoNat = fakeNet({ iptVersion: 'iptables v1.8.9 (nf_tables)' });
    await P.leftovers(nftNoNat.exec, fakeSys().sys, null);
    assert.ok(!nftNoNat.st.calls.some((c) => c.includes('-t nat')));
    assert.ok(!nftNoNat.st.calls.some((c) => c.includes('addr del')));
  });

  it('parseSkip', () => {
    assert.deepEqual([...parseSkip('vip, dhcp-servers')].sort(), ['dhcpServers', 'vip']);
    assert.equal(parseSkip('all').size, 6);
    assert.deepEqual([...parseSkip('dhcp-ha')], ['dhcpHa']);
    assert.equal(parseSkip('').size, 0);
  });
});

// ─── Selbsttest der Notleitung (Schritt 1) ─────────────────────────────

describe('uplink self-test: räumt auch bei Fehlern auf', () => {
  it('Prüfroute wirft: Prüfregel trotzdem gelöscht', async () => {
    const net = fakeNet();
    const io = { exec: async (b, a) => { if (a.includes('route') && a.includes('add')) throw new Error('boom'); return net.exec(b, a); } };
    await assert.rejects(uplinkPlatform.selfTest({ io, lan: LAN }));
    assert.equal(net.st.rules.size, 0);
  });
  it('leftovers: Prüfregel und Prüfroute', () => {
    assert.equal(uplinkPlatform.leftovers().length, 2);
  });
});

// ─── der ganze Lauf ─────────────────────────────────────────────────────

function manager(o = {}) {
  const net = fakeNet(o.net || {});
  const f = fakeSys(o.sys || {});
  let uplinkRuns = 0;
  const uplink = { runSelfTest: async () => { uplinkRuns += 1; }, platformCheck: () => ({ failoverUplink: { ok: true, reason: null, counter: 'iptables' } }) };
  const pc = new PlatformCheck({ io: { exec: net.exec }, uplink, lan: () => LAN, homeRouter: () => HOME_ROUTER, sys: f.sys, skip: o.skip || new Set(), timeoutMs: o.timeoutMs || 5000, informWaitMs: o.informWaitMs || 150, addressRecheckMs: 10, hooksDir: () => null });
  return { pc, net, f, uplinkRuns: () => uplinkRuns };
}

describe('platform check manager', () => {
  it('ohne Lauf: alles „nicht geprüft“, failoverUplink aus Schritt 1', () => {
    const x = manager();
    const pc = x.pc.platformCheck();
    assert.equal(pc.failoverUplink.ok, true);
    for (const n of ['routing', 'vip', 'dhcp', 'dhcpServers']) assert.deepEqual(pc[n], { ok: null, reason: 'not_tested', hints: [] });
  });

  it('ein Lauf: räumt zuerst Reste weg, prüft alle Bausteine, hinterlässt nichts', async () => {
    const x = manager();
    await x.pc.runAll('start');
    const pc = x.pc.platformCheck();
    assert.equal(pc.routing.ok, true);
    assert.equal(pc.vip.ok, true);
    assert.equal(pc.dhcp.ok, true);
    assert.equal(pc.dhcpServers.ok, true);
    assert.ok(x.net.clean());
    assert.equal(x.f.openSockets(), 0);
    const firstChange = x.net.st.calls.findIndex((c) => / add /.test(c) && !c.startsWith('nft add table') && !c.includes('-V'));
    const lastLeftover = x.net.st.calls.findIndex((c) => c === `nft delete table ip ${P.NFT_TABLE}`);
    assert.ok(lastLeftover >= 0 && lastLeftover < firstChange, 'Reste vor der ersten Änderung entfernt');
    const t = x.pc.telemetry();
    assert.equal(t.trigger, 'start');
    assert.equal(t.running, false);
    assert.equal(x.uplinkRuns(), 0, 'beim Start prüft sich die Notleitung selbst');
  });

  it('„Erneut prüfen“: neue Kennung läuft (mit der Notleitung), dieselbe nicht noch einmal', async () => {
    const x = manager();
    await x.pc.apply({ run: 1700000000000 });
    assert.equal(x.uplinkRuns(), 1);
    assert.equal(x.pc.telemetry().handled, 1700000000000);
    assert.equal(x.pc.apply({ run: 1700000000000 }), null);
    assert.equal(x.pc.apply(undefined), null);
    assert.equal(x.pc.apply({ run: 'x' }), null);
  });

  it('abgeschaltete Proben (GC_SELFTEST_SKIP): „nicht prüfbar – abgeschaltet“, ohne Befehl', async () => {
    const x = manager({ skip: new Set(['vip', 'dhcpServers']) });
    await x.pc.runAll('start');
    assert.deepEqual([x.pc.platformCheck().vip.ok, x.pc.platformCheck().vip.reason], [null, 'skipped']);
    assert.equal(x.pc.platformCheck().dhcpServers.reason, 'skipped');
    assert.ok(!x.net.st.calls.some((c) => c.includes('keepalived')));
    assert.equal(x.f.world.sent.length, 0);
  });

  it('Beenden mitten im Lauf: bricht ab, räumt auf, kein weiterer Lauf', async () => {
    const x = manager({ informWaitMs: 5000 });
    const run = x.pc.runAll('start');
    await new Promise((r) => setTimeout(r, 40)); // steckt im Warten auf DHCP-Antworten
    await x.pc.stop();
    await run;
    assert.ok(x.net.clean());
    assert.equal(x.f.openSockets(), 0);
    assert.equal(x.pc.platformCheck().dhcpServers.reason, 'aborted');
    assert.equal(await x.pc.runAll('manual'), null);
  });

  it('Anfrage während eines Laufs: läuft danach noch einmal', async () => {
    const x = manager();
    const a = x.pc.runAll('start');
    x.pc.runAll('manual', { uplink: true });
    await a;
    await new Promise((r) => setTimeout(r, 10));
    while (x.pc.current) await x.pc.current;
    assert.equal(x.uplinkRuns(), 1);
    assert.equal(x.pc.telemetry().trigger, 'manual');
  });

  it('Zeitgrenze je Probe: „nicht prüfbar“, danach sauber', async () => {
    const x = manager({ net: { hang: /keepalived/, hangMs: 200 }, timeoutMs: 50 });
    await x.pc.runAll('start');
    assert.deepEqual([x.pc.platformCheck().vip.ok, x.pc.platformCheck().vip.reason], [null, 'timeout']);
    assert.ok(x.net.clean());
  });
});
