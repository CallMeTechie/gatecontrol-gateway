#!/usr/bin/env node
'use strict';

// Live-Test der Lastverteilung (Schritt 6, docs/house-failover.md „Lastverteilung“) mit echtem keepalived (zwei
// VRRP-Instanzen), iptables, ip rule und conntrack in eigenen Netz-Namensräumen – NUR als root in eigenem Netz- und
// Mount-Namensraum ausführen:
//
//   sudo unshare -nm node tests/live/house-lb-live.js
//   sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/house-lb-live.js
//
// Aufbau (RFC 5737): Heimnetz 198.51.100.0/24 auf der Brücke br0 – Heimrouter .1, Gateway 1 .20, Gateway 2 .21,
// ein Gerät .50 mit der Router-Adresse .10 als Default; der Ersatzrouter hängt mit 192.0.2.1/24 am selben Switch
// (Variante A), die Gateways haben dort wie bei der Notleitung je eine zweite Adresse (.254, .253).
// „Internet“ 203.0.113.0/24 auf der Brücke brw: Heimrouter .1 und Ersatzrouter .2 (beide mit NAT), ein Server .10,
// der die Absenderadresse zurückgibt (.1 = über das Festnetz, .2 = über LTE).
//
// Wie tests/live/house-live.js, aber mit zwei Router-Adressen A (.10) und B (.11) und zwei Geräten: .50 nutzt A,
// .51 nutzt B (feste Verteilung vom Server). Gekreuzte Prioritäten: Gateway 1 A 150 / B 100, Gateway 2 A 100 / B 150,
// Rückkehr nach preempt_delay (hier 3 s statt 60 s).
//
// Geprüft:
//   1. normal hält jedes Gateway eine Adresse (1 → A, 2 → B), beide Geräte über den Heimrouter
//   2. Festnetz weg: beide Gateways leiten über den Ersatzrouter (zwei NAT-Wege), beide Geräte erreichen den Server
//   3. Gateway 1 weg (Kabel gezogen): Gateway 2 hält A und B, beide Geräte erreichen den Server weiter
//   4. Gateway 1 zurück: nach der Wartezeit holt es A zurück, Gateway 2 behält B – die Verteilung laut Entwurf
//   5. Festnetz zurück: beide wieder über den Heimrouter
//   6. Lastverteilung aus (ohne B): B verschwindet, A bleibt auf Gateway 1 ohne Unterbrechung
//   7. ausschalten: alles weg auf beiden, wie vorher

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const readline = require('node:readline');
const { execFile, execFileSync, spawn } = require('node:child_process');

const IPT = process.env.GC_LIVE_IPTABLES || 'iptables';
const LAN = '198.51.100';
const VIP = `${LAN}.10`;
const VIPB = `${LAN}.11`;
const CLIENT = `${LAN}.50`;
const CLIENT2 = `${LAN}.51`;
const DELAY_S = 3;
const HOME = `${LAN}.1`;
const BACKUP = '192.0.2.1';
const SRV = '203.0.113.10';
const GW = {
  1: { ns: 'hgw1', ip: `${LAN}.20`, up: '192.0.2.254', prio: 150, prioB: 100 },
  2: { ns: 'hgw2', ip: `${LAN}.21`, up: '192.0.2.253', prio: 100, prioB: 150 },
};

function sh(cmd, args) { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
function nsx(ns, cmd, args) { return sh('ip', ['netns', 'exec', ns, cmd, ...args]); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`Zeitüberschreitung: ${label}`);
    await sleep(250);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-house-lb-live-'));
// iptables-legacy für alle Gateway-Prozesse: ein eigener Pfad mit „iptables“ davor
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
if (IPT !== 'iptables') fs.symlinkSync(sh('sh', ['-c', `command -v ${IPT}`]).trim(), path.join(bin, 'iptables'));
const PATHX = `${bin}:${process.env.PATH}`;

// ─── Netz ────────────────────────────────────────────────────────────────
sh('mount', ['-t', 'sysfs', 'none', '/sys']);
fs.mkdirSync('/run/netns', { recursive: true });
sh('mount', ['-t', 'tmpfs', 'none', '/run/netns']);
// keepalived (enable_script_security) verlangt Skripte in Ordnern, die nur root schreiben darf
fs.mkdirSync('/run/gchouse', { recursive: true });
sh('mount', ['-t', 'tmpfs', '-o', 'mode=0755', 'none', '/run/gchouse']);
sh('ip', ['link', 'set', 'lo', 'up']);
for (const br of ['br0', 'brw']) {
  sh('ip', ['link', 'add', br, 'type', 'bridge']);
  sh('ip', ['link', 'set', br, 'type', 'bridge', 'forward_delay', '0']);
  sh('ip', ['link', 'set', br, 'up']);
}
function port(ns, ifname, br, addrs) {
  const outer = `v${ns}${ifname}`.slice(0, 15);
  sh('ip', ['link', 'add', outer, 'type', 'veth', 'peer', 'name', ifname]);
  sh('ip', ['link', 'set', ifname, 'netns', ns]);
  sh('ip', ['link', 'set', outer, 'master', br]);
  sh('ip', ['link', 'set', outer, 'up']);
  nsx(ns, 'ip', ['link', 'set', ifname, 'up']);
  for (const a of addrs) nsx(ns, 'ip', ['addr', 'add', a, 'dev', ifname]);
}
for (const ns of ['hsrv', 'hhome', 'hlte', 'hgw1', 'hgw2', 'hcl', 'hcl2']) {
  sh('ip', ['netns', 'add', ns]);
  nsx(ns, 'ip', ['link', 'set', 'lo', 'up']);
}
port('hsrv', 'w0', 'brw', [`${SRV}/24`]);
port('hhome', 'e0', 'br0', [`${HOME}/24`]);
port('hhome', 'w0', 'brw', ['203.0.113.1/24']);
port('hlte', 'e0', 'br0', [`${BACKUP}/24`]);
port('hlte', 'w0', 'brw', ['203.0.113.2/24']);
for (const ns of ['hhome', 'hlte']) {
  nsx(ns, 'sh', ['-c', 'echo 1 > /proc/sys/net/ipv4/ip_forward']);
  nsx(ns, 'iptables', ['-t', 'nat', '-A', 'POSTROUTING', '-o', 'w0', '-j', 'MASQUERADE']);
}
for (const k of Object.keys(GW)) {
  const g = GW[k];
  // die zweite Adresse im Netz des Ersatzrouters setzt sonst die Notleitung (src/uplink)
  port(g.ns, 'e0', 'br0', [`${g.ip}/24`, `${g.up}/24`]);
  nsx(g.ns, 'ip', ['route', 'add', 'default', 'via', HOME, 'dev', 'e0']);
}
port('hcl', 'e0', 'br0', [`${CLIENT}/24`]);
nsx('hcl', 'ip', ['route', 'add', 'default', 'via', VIP, 'dev', 'e0']);
port('hcl2', 'e0', 'br0', [`${CLIENT2}/24`]);
nsx('hcl2', 'ip', ['route', 'add', 'default', 'via', VIPB, 'dev', 'e0']);

// Server: gibt die Absenderadresse zurück
const srv = spawn('ip', ['netns', 'exec', 'hsrv', process.execPath, '-e',
  "require('http').createServer((q,s)=>s.end(q.socket.remoteAddress.replace('::ffff:',''))).listen(8080,'0.0.0.0',()=>console.log('up'))"], { stdio: ['ignore', 'pipe', 'inherit'] });

function fetchFromClient(ns = 'hcl') {
  return new Promise((resolve) => {
    execFile('ip', ['netns', 'exec', ns, process.execPath, '-e',
      `require('http').get({host:'${SRV}',port:8080,timeout:4000,agent:false},(r)=>{let b='';r.on('data',(d)=>b+=d);r.on('end',()=>console.log(b))}).on('timeout',function(){this.destroy();console.log('ERR timeout')}).on('error',(e)=>console.log('ERR '+e.code))`],
    { timeout: 8000 }, (e, so) => resolve(String(so || '').trim() || 'ERR none'));
  });
}

/** Alles, was das Haus-Failover anfassen darf – vorher und nachher gleich. */
function snapshot(ns) {
  // iptables: nur Regeln und eigene Ketten (leere eingebaute Tabellen dürfen bleiben – legacy lädt sie beim ersten Zugriff)
  const save = IPT === 'iptables' ? 'iptables-save' : 'iptables-legacy-save';
  const ipt = nsx(ns, 'sh', ['-c', `${save} 2>/dev/null || true`]).split('\n').filter((l) => /^-A /.test(l) || /^:GC_/.test(l)).sort().join('\n');
  return {
    rules: nsx(ns, 'ip', ['-4', 'rule', 'show']),
    routes: nsx(ns, 'ip', ['-4', 'route', 'show', 'table', 'all']),
    addrs: nsx(ns, 'ip', ['-4', '-o', 'addr', 'show']).replace(/valid_lft.*$/gm, ''),
    ipt,
    forward: nsx(ns, 'cat', ['/proc/sys/net/ipv4/ip_forward']).trim(),
  };
}

// ─── Gateways (je ein Prozess im eigenen Namensraum) ─────────────────────
let reqId = 0;
function startNode(k) {
  const g = GW[k];
  g.state = g.state || fs.mkdtempSync(path.join(tmp, `state-${k}-`));
  g.run = `/run/gchouse/lb${k}`;
  const p = spawn('ip', ['netns', 'exec', g.ns, process.execPath, path.join(__dirname, 'house-node.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PATH: PATHX, GC_LIVE_IFACE: 'e0', GC_LIVE_LAN_IP: g.ip, GC_LIVE_CIDR: `${LAN}.0/24`, GC_LIVE_STATE: g.state, GC_HOUSE_RUN_DIR: g.run, GC_LIVE_FAST_TICK: '1000', LOG_LEVEL: 'warn' },
  });
  g.proc = p;
  g.waiting = new Map();
  readline.createInterface({ input: p.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch (_e) { return; }
    if (m.ready && g.onReady) g.onReady();
    if (m.id && g.waiting.has(m.id)) { g.waiting.get(m.id)(m); g.waiting.delete(m.id); }
  });
  return new Promise((r) => { g.onReady = r; });
}
function send(k, msg) {
  const g = GW[k];
  const id = ++reqId;
  return new Promise((resolve) => { g.waiting.set(id, resolve); g.proc.stdin.write(JSON.stringify({ ...msg, id }) + '\n'); });
}
const tel = async (k) => (await send(k, { cmd: 'telemetry' }));
function house(k, lb = true) {
  const g = GW[k];
  const other = Object.keys(GW).filter((x) => x !== k).map((x) => GW[x].ip);
  return {
    enabled: true, mode: 'on', gen: 1, vip: VIP, prefix: 24, vrid: 42, priority: g.prio, peers: other, auth: 'Abc12345', router: HOME, devices: [CLIENT, CLIENT2],
    limitMb: 2048, dayLimitMb: 300, rateKbit: 0, ...(lb ? { b: { vip: VIPB, vrid: 43, priority: g.prioB, devices: [CLIENT2] }, preemptDelayS: DELAY_S } : {}),
  };
}
const uplinkOf = (k) => ({ router: BACKUP, address: GW[k].up, prefix: 24 });
const keepalivedPid = (k) => { try { return Number(fs.readFileSync(path.join(GW[k].run, 'keepalived.pid'), 'utf8').trim()) || null; } catch (_e) { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_e) { return false; } };
/** Wer hält welche Adresse? → { A: '1'|'2'|null, B: … } aus der Telemetrie (vips) */
async function holders() {
  const out = { A: null, B: null };
  for (const k of Object.keys(GW)) {
    const t = (await tel(k)).telemetry;
    for (const v of t.vips || []) if (v.holds) out[v.name] = out[v.name] ? 'both' : k;
  }
  return out;
}
const reach = (ns, want) => until(`${ns} → Server über ${want}`, async () => { const r = await fetchFromClient(ns); return r === want ? r : null; });
const holdsOn = (ns, ip) => nsx(ns, 'ip', ['-4', '-o', 'addr', 'show', 'dev', 'e0']).includes(`${ip}/`);

(async () => {
  console.log(`keepalived: ${sh('sh', ['-c', 'keepalived --version 2>&1']).split('\n')[0] || '?'} · ${sh('sh', ['-c', `PATH=${PATHX} iptables -V`]).trim()}`);
  await new Promise((r) => srv.stdout.once('data', r));
  const before = { 1: snapshot('hgw1'), 2: snapshot('hgw2') };
  for (const k of Object.keys(GW)) await startNode(k);

  // 1. normal: jedes Gateway hält eine Adresse (gekreuzte Prioritäten, nach der Wartezeit auch bei versetztem Start)
  for (const k of Object.keys(GW)) assert.equal((await send(k, { cmd: 'apply', house: house(k), uplink: uplinkOf(k), failover: false })).ok, true);
  await until('Gateway 1 hält A, Gateway 2 hält B', async () => { const h = await holders(); return h.A === '1' && h.B === '2'; }, 40_000);
  assert.equal(holdsOn('hgw1', VIPB), false, 'Gateway 1 hält B nicht');
  assert.equal(holdsOn('hgw2', VIP), false, 'Gateway 2 hält A nicht');
  assert.equal(await reach('hcl', '203.0.113.1'), '203.0.113.1');
  assert.equal(await reach('hcl2', '203.0.113.1'), '203.0.113.1');
  const conf = fs.readFileSync(path.join(GW[1].run, 'keepalived.conf'), 'utf8');
  assert.ok(conf.includes('vrrp_instance GC_HOUSE_B {') && conf.includes(`preempt_delay ${DELAY_S}`));
  console.log('ok 1 – Gateway 1 hält A, Gateway 2 hält B; beide Geräte über den Heimrouter');

  // 2. Festnetz weg → beide Gateways leiten über den Ersatzrouter
  nsx('hhome', 'ip', ['link', 'set', 'w0', 'down']);
  for (const k of Object.keys(GW)) await send(k, { cmd: 'uplink', failover: true });
  await until('beide: Weg LTE', async () => (await tel('1')).telemetry.path === 'lte' && (await tel('2')).telemetry.path === 'lte');
  assert.equal(await reach('hcl', '203.0.113.2'), '203.0.113.2');
  assert.equal(await reach('hcl2', '203.0.113.2'), '203.0.113.2');
  for (const ns of ['hgw1', 'hgw2']) {
    const nat = nsx(ns, 'sh', ['-c', `PATH=${PATHX} iptables -w -t nat -n -v -x -L GC_HOUSE_NAT`]);
    assert.ok(/^\s*[1-9]\d*\s+\d+\s+MASQUERADE/m.test(nat), `${ns}: NAT zählt\n${nat}`);
  }
  console.log('ok 2 – Festnetz weg: beide Gateways leiten ihr Gerät über den Ersatzrouter (zwei NAT-Wege)');

  // 3. Gateway 1 weg → Gateway 2 hält beide Adressen
  nsx('hgw1', 'ip', ['link', 'set', 'e0', 'down']);
  const t3 = Date.now();
  await until('Gateway 2 hält A und B', async () => { const t = (await tel('2')).telemetry; return t.vips.every((v) => v.holds); }, 20_000);
  const took = (Date.now() - t3) / 1000;
  assert.equal(await reach('hcl', '203.0.113.2'), '203.0.113.2');
  assert.equal(await reach('hcl2', '203.0.113.2'), '203.0.113.2');
  assert.ok((await tel('2')).events.some((e) => e.kind === 'house_role' && e.vip === 'A' && e.role === 'master'), 'Ereignis: A übernommen');
  console.log(`ok 3 – Gateway 1 weg: Gateway 2 hält A und B nach ${took.toFixed(1)} s, beide Geräte erreichen den Server`);

  // 4. Gateway 1 zurück → holt A nach der Wartezeit zurück, B bleibt bei Gateway 2
  nsx('hgw1', 'ip', ['link', 'set', 'e0', 'up']);
  nsx('hgw1', 'ip', ['route', 'replace', 'default', 'via', HOME, 'dev', 'e0']);
  const t4 = Date.now();
  await until('Gateway 1 hält wieder A, Gateway 2 nur B', async () => { const h = await holders(); return h.A === '1' && h.B === '2'; }, 40_000);
  const back = (Date.now() - t4) / 1000;
  assert.ok(back >= DELAY_S - 0.5, `erst nach der Wartezeit (${back.toFixed(1)} s)`);
  assert.equal(await reach('hcl', '203.0.113.2'), '203.0.113.2');
  assert.equal(await reach('hcl2', '203.0.113.2'), '203.0.113.2');
  console.log(`ok 4 – Gateway 1 zurück: A nach ${back.toFixed(1)} s wieder bei Gateway 1 (Wartezeit ${DELAY_S} s), B bleibt bei Gateway 2`);

  // 5. Festnetz zurück
  nsx('hhome', 'ip', ['link', 'set', 'w0', 'up']);
  for (const k of Object.keys(GW)) await send(k, { cmd: 'uplink', failover: false });
  await until('beide: Weg Heimrouter', async () => (await tel('1')).telemetry.path === 'lan' && (await tel('2')).telemetry.path === 'lan');
  assert.equal(await reach('hcl', '203.0.113.1'), '203.0.113.1');
  assert.equal(await reach('hcl2', '203.0.113.1'), '203.0.113.1');
  console.log('ok 5 – Festnetz zurück: beide Geräte wieder über den Heimrouter');

  // 6. Lastverteilung aus: B weg, A bleibt (kein Neustart von keepalived)
  const pidA = keepalivedPid('1');
  for (const k of Object.keys(GW)) assert.equal((await send(k, { cmd: 'apply', house: house(k, false) })).ok, true);
  await until('B auf keinem Gateway', () => !holdsOn('hgw1', VIPB) && !holdsOn('hgw2', VIPB), 15_000);
  assert.equal(keepalivedPid('1'), pidA, 'keepalived nur neu geladen');
  assert.ok(holdsOn('hgw1', VIP), 'A bleibt auf Gateway 1');
  assert.equal(await reach('hcl', '203.0.113.1'), '203.0.113.1');
  // das Gerät an B bekommt beim nächsten DHCP-Verlängern Adresse A – hier von Hand
  nsx('hcl2', 'ip', ['route', 'replace', 'default', 'via', VIP, 'dev', 'e0']);
  assert.equal(await reach('hcl2', '203.0.113.1'), '203.0.113.1');
  console.log('ok 6 – Lastverteilung aus: B entfernt, A bleibt ohne Unterbrechung; das Gerät von B geht über A');

  // 7. ausschalten
  for (const k of Object.keys(GW)) {
    const pid = keepalivedPid(k);
    await send(k, { cmd: 'apply', house: undefined });
    await until(`keepalived ${k} beendet`, () => !alive(pid), 10_000);
    assert.deepEqual(snapshot(GW[k].ns), before[k], `Gateway ${k}: nach „aus“ wie vorher`);
  }
  console.log('ok 7 – ausgeschaltet: beide Gateways wie vorher');

  for (const k of Object.keys(GW)) GW[k].proc.kill();
  srv.kill();
  console.log('Lastverteilung live: alles ok');
  process.exit(0);
})().catch((err) => {
  console.error('FEHLER:', err && err.stack ? err.stack : err);
  try {
    for (const k of Object.keys(GW)) {
      console.error(`gw${k}:`, nsx(GW[k].ns, 'ip', ['-4', '-o', 'addr', 'show', 'dev', 'e0']).trim().replace(/\s+/g, ' '));
      for (const f of ['state', 'state.b']) { try { console.error(`gw${k} ${f}:`, fs.readFileSync(path.join(GW[k].run, f), 'utf8').trim()); } catch (_e) { /* fehlt */ } }
    }
  } catch (_e) { /* Diagnose */ }
  try { for (const k of Object.keys(GW)) if (GW[k].proc) GW[k].proc.kill(); srv.kill(); } catch (_e) { /* weg */ }
  try { for (const k of Object.keys(GW)) { const p = keepalivedPid(k); if (p) process.kill(p); } } catch (_e) { /* weg */ }
  process.exit(1);
});
