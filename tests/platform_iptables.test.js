'use strict';

// Wahl der iptables-Fassung (src/platform/iptables.js) an einem nachgebauten Kernel: je Fassung Tabellen mit Regeln,
// wahlweise nicht vorhanden. Mit echtem Kernel: tests/live/home-start.sh und home-pair.sh.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { chooseIptables, iptablesState, dropFromOther, isOwn, BINS } = require('../src/platform/iptables');
const P = require('../src/platform/probes');

/** kernel: { legacy: { filter: [Zeilen wie -S], nat: … } | null, nft: … }; fail: (backend, args) → Fehlertext */
function fake(kernel, { fail = () => null, nftTables = '' } = {}) {
  const calls = [];
  const env = {};
  const written = [];
  const byBin = { [BINS.legacy]: 'legacy', [BINS.nft]: 'nft' };
  const exec = async (bin, args) => {
    if (bin === 'nft') {
      if (!kernel.nft) return { ok: false, stdout: '', stderr: 'Protocol not supported' };
      if (args.length === 2) return { ok: true, stdout: nftTables, stderr: '' };
      return { ok: true, stdout: args[2] === 'ip' ? Object.keys(kernel.nft).map((t) => `table ip ${t}`).join('\n') : '', stderr: '' };
    }
    const b = byBin[bin];
    calls.push([b, ...args]);
    const k = kernel[b];
    if (!k) return { ok: false, stdout: '', stderr: "modprobe: can't change directory\niptables: can't initialize iptables table `filter'" };
    const a = args.slice(args[1] === '-w' ? 2 : 1);
    const t = a[0] === '-t' ? a[1] : 'filter';
    const [verb, ...rest] = a[0] === '-t' ? a.slice(2) : a;
    const err = fail(b, args);
    if (err) return { ok: false, stdout: '', stderr: err };
    const rules = k[t] || (k[t] = []);
    if (verb === '-S') return { ok: true, stdout: rules.join('\n'), stderr: '' };
    const has = (l) => rules.indexOf(l);
    if (verb === '-N') { if (has(`-N ${rest[0]}`) >= 0) return { ok: false, stderr: 'exists' }; rules.push(`-N ${rest[0]}`); return { ok: true, stdout: '' }; }
    if (verb === '-A') { rules.push(`-A ${rest.join(' ')}`); return { ok: true, stdout: '' }; }
    if (verb === '-F') { k[t] = rules.filter((l) => !l.startsWith(`-A ${rest[0]} `)); return { ok: true, stdout: '' }; }
    const i = has(verb === '-X' ? `-N ${rest[0]}` : `-A ${rest.join(' ')}`);
    if (i < 0) return { ok: false, stdout: '', stderr: 'No chain/target/match by that name' };
    rules.splice(i, 1);
    return { ok: true, stdout: '' };
  };
  const read = (f) => (f === '/proc/net/ip_tables_names' && kernel.legacy ? `${Object.keys(kernel.legacy).join('\n')}\n` : '');
  return { io: { exec, read }, calls, env, written, run: (o = {}) => chooseIptables({ exec, read, has: () => true, write: (b) => written.push(b), env, ...o }) };
}

describe('iptables: nf_tables oder legacy', () => {
  it('Raspberry Pi OS ab 6.18 (kein x_tables): nf_tables, Regeln von Docker unberührt, Prüfkette weg', async () => {
    const docker = { filter: ['-P FORWARD DROP', '-N DOCKER', '-A FORWARD -j DOCKER'], nat: ['-N DOCKER'] };
    const k = { legacy: null, nft: structuredClone(docker) };
    const f = fake(k);
    const r = await f.run();
    assert.deepEqual([r.managed, r.backend, r.ok], [true, 'nft', true]);
    assert.deepEqual(k.nft, docker);
    assert.equal(f.env.GC_IPTABLES_BACKEND, 'nft');
    assert.deepEqual(f.written, ['nft']);
  });

  it('Synology (kein nf_tables): legacy', async () => {
    const r = await fake({ legacy: { filter: ['-N DOCKER'], nat: [] }, nft: null }).run();
    assert.deepEqual([r.backend, r.ok], ['legacy', true]);
  });

  it('beide gehen: legacy wie bisher; wo der Host FORWARD sperrt bzw. Docker seine Regeln hat, gilt dessen Fassung', async () => {
    const pick = async (k, o) => (await fake(k, o).run()).backend;
    assert.equal(await pick({ legacy: {}, nft: {} }), 'legacy');
    assert.equal(await pick({ legacy: {}, nft: { filter: ['-N DOCKER'] } }), 'nft');
    assert.equal(await pick({ legacy: {}, nft: {} }, { nftTables: 'table ip docker-bridges' }), 'nft');
    assert.equal(await pick({ legacy: { filter: ['-N DOCKER'] }, nft: { filter: ['-P FORWARD DROP'] } }), 'nft');
    assert.equal(await pick({ legacy: { filter: ['-P FORWARD DROP'] }, nft: { filter: ['-N DOCKER'] } }), 'legacy');
    assert.equal(await pick({ legacy: { filter: ['-N GC_HOUSE_FWD', '-A FORWARD -j GC_HOUSE_FWD'], nat: ['-A PREROUTING -d 192.168.2.250/32 -p tcp -m tcp --dport 445 -j REDIRECT --to-ports 14450'] }, nft: { filter: ['-N DOCKER'] } }), 'nft', 'eigene Regeln zählen nicht');
  });

  it('Wechsel legacy → nf_tables: nur eigene Ketten und Sprünge verschwinden aus legacy', async () => {
    const k = { legacy: {
      filter: ['-P INPUT ACCEPT', '-N GC_HOUSE_FWD', '-N GC_HOUSE_LTE', '-N GC_UPLINK_IN', '-N FREMD', '-A INPUT -d 192.0.2.5/32 -j GC_UPLINK_IN', '-A INPUT -s 192.0.2.9/32 -j DROP', '-A FORWARD -j GC_HOUSE_FWD', '-A GC_HOUSE_FWD -s 192.0.2.1/32 -j GC_HOUSE_LTE', '-A FORWARD -j FREMD'],
      nat: ['-N GC_HOUSE_NAT', '-A POSTROUTING -j GC_HOUSE_NAT', '-A PREROUTING -d 192.168.2.250/32 -p tcp -m tcp --dport 445 -j REDIRECT --to-ports 14450'],
    }, nft: { filter: ['-P FORWARD DROP'] } };
    const r = await fake(k).run();
    assert.equal(r.backend, 'nft');
    assert.deepEqual(k.legacy.filter, ['-P INPUT ACCEPT', '-N FREMD', '-A INPUT -s 192.0.2.9/32 -j DROP', '-A FORWARD -j FREMD']);
    // ohne eigene Kette: erst die Freigabe selbst löscht sie, mit genauen Werten
    assert.equal(k.legacy.nat.length, 1);
    await dropFromOther('nat', ['-t', 'nat', '-D', 'PREROUTING', '-d', '192.168.2.250/32', '-p', 'tcp', '-m', 'tcp', '--dport', '445', '-j', 'REDIRECT', '--to-ports', '14450'], fake(k).io);
    assert.equal(k.legacy.nat.length, 0);
  });

  it('Probe scheitert an einer Regel (REDIRECT fehlt): die andere Fassung, Prüfkette auch dort weg', async () => {
    const k = { legacy: { filter: ['-N DOCKER'], nat: [] }, nft: {} };
    const r = await fake(k, { fail: (b, a) => (b === 'legacy' && a.includes('REDIRECT') && a.includes('-A') ? "Couldn't load target `REDIRECT'" : null) }).run();
    assert.equal(r.backend, 'nft');
    assert.deepEqual(k.legacy.nat, []);
  });

  it('keine geht: Selbsttest routing sagt es, statt mit einer nft-Prüftabelle zu bestehen', async () => {
    const f = fake({ legacy: null, nft: null });
    const r = await f.run();
    assert.deepEqual([r.managed, r.backend, r.ok, r.table], [true, null, false, 'filter']);
    assert.match(r.error, /legacy \(filter\).*nft \(filter\)/);
    assert.equal(f.env.GC_IPTABLES_BACKEND, 'legacy', 'was in legacy geht, bleibt nutzbar');
    const ok = async () => ({ ok: true, stdout: '', stderr: '' });
    const res = await P.routing({ exec: ok, change: ok }, { sys: { readText: () => '1', writable: () => true }, iptables: iptablesState() });
    assert.deepEqual([res.ok, res.reason], [false, 'no_iptables']);
    const nat = await P.routing({ exec: ok, change: ok }, { sys: { readText: () => '1', writable: () => true }, iptables: { managed: true, ok: false, table: 'nat' } });
    assert.equal(nat.reason, 'no_nat');
  });

  it('GC_IPTABLES erzwingt eine; nativ (kein Image) passiert nichts; Fehler halten den Start nicht auf', async () => {
    const f = fake({ legacy: {}, nft: {} });
    f.env.GC_IPTABLES = 'nft';
    assert.equal((await f.run()).backend, 'nft');
    const n = fake({ legacy: {}, nft: {} });
    assert.deepEqual([(await n.run({ has: () => false })).managed, n.calls.length], [false, 0]);
    const r = await fake({ legacy: {}, nft: {} }).run({ exec: async () => { throw new Error('kaputt'); } });
    assert.deepEqual([r.managed, r.ok], [true, null]);
  });

  it('erkennt eigene Regeln', () => {
    for (const l of ['-N GC_HOUSE_OUT', '-A OUTPUT -s 192.0.2.5/32 -j GC_UPLINK_OUT', '-A OUTPUT -m owner --uid-owner 61001 -j GC_EDGE']) assert.equal(isOwn(l), true, l);
    for (const l of ['-N DOCKER', '-N GC_FREMD', '-A PREROUTING -p tcp --dport 445 -j REDIRECT --to-ports 1', '-A FORWARD -j DOCKER-USER']) assert.equal(isOwn(l), false, l);
  });
});
