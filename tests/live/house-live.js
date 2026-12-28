#!/usr/bin/env node
'use strict';

// Live-Test des Haus-Failovers (docs/house-failover.md) mit echtem keepalived, iptables, ip rule und conntrack
// in eigenen Netz-Namensräumen – NUR als root in eigenem Netz- und Mount-Namensraum ausführen:
//
//   sudo unshare -nm node tests/live/house-live.js
//   sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/house-live.js
//
// Im Image des Gateways (dort reicht native/gc-iptables.sh an die gewählte Fassung weiter) je Gateway eine andere,
// z. B. Raspberry Pi neben Synology: GC_LIVE_BACKEND_1=nft GC_LIVE_BACKEND_2=legacy
//
// Aufbau (RFC 5737): Heimnetz 198.51.100.0/24 auf der Brücke br0 – Heimrouter .1, Gateway 1 .20, Gateway 2 .21,
// ein Gerät .50 mit der Router-Adresse .10 als Default; der Ersatzrouter hängt mit 192.0.2.1/24 am selben Switch
// (Variante A), die Gateways haben dort wie bei der Notleitung je eine zweite Adresse (.254, .253).
// „Internet“ 203.0.113.0/24 auf der Brücke brw: Heimrouter .1 und Ersatzrouter .2 (beide mit NAT), ein Server .10,
// der die Absenderadresse zurückgibt (.1 = über das Festnetz, .2 = über LTE).
//
// Geprüft:
//   1. genau ein Gateway hält die Router-Adresse (nopreempt: wer zuerst gewählt ist; meist Priorität 150), das andere
//      ist BACKUP; das Gerät erreicht den Server über den Heimrouter (ohne NAT am Gateway), ICMP-Redirects verworfen
//   2. Festnetz weg (Notleitung aktiv): Verkehr des Geräts über den Ersatzrouter mit MASQUERADE, Zähler zählen
//   3. MASTER weg (Kabel gezogen): das andere übernimmt in wenigen Sekunden, das Gerät erreicht den Server weiter
//   4. nopreempt: das alte MASTER zurück → bleibt BACKUP
//   5. Festnetz zurück: wieder über den Heimrouter
//   6. Abbruch: Prozess eines Gateways hart beendet (keepalived läuft weiter) → neuer Start mit „aus“ räumt alles ab
//   7. das andere ordentlich beendet und ausgeschaltet → alles weg; ip_forward wie vorher

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const readline = require('node:readline');
const { execFile, execFileSync, spawn } = require('node:child_process');

const IPT = process.env.GC_LIVE_IPTABLES || 'iptables';
const LAN = '198.51.100';
const VIP = `${LAN}.10`;
const CLIENT = `${LAN}.50`;
const HOME = `${LAN}.1`;
const BACKUP = '192.0.2.1';
const SRV = '203.0.113.10';
const GW = {
  1: { ns: 'hgw1', ip: `${LAN}.20`, up: '192.0.2.254', prio: 150 },
  2: { ns: 'hgw2', ip: `${LAN}.21`, up: '192.0.2.253', prio: 100 },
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-house-live-'));
// iptables-legacy für alle Gateway-Prozesse: ein eigener Pfad mit „iptables“ davor
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
if (IPT !== 'iptables') fs.symlinkSync(sh('sh', ['-c', `command -v ${IPT}`]).trim(), path.join(bin, 'iptables'));
const PATHX = `${bin}:${process.env.PATH}`;
/** Fassung von iptables eines Gateways (nur im Image): Variable für native/gc-iptables.sh */
const backendOf = (ns) => process.env[`GC_LIVE_BACKEND_${String(ns).replace('hgw', '')}`] || '';
const iptEnv = (ns) => `PATH=${PATHX} GC_IPTABLES_BACKEND=${backendOf(ns)}`;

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
for (const ns of ['hsrv', 'hhome', 'hlte', 'hgw1', 'hgw2', 'hcl']) {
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

// Server: gibt die Absenderadresse zurück
const srv = spawn('ip', ['netns', 'exec', 'hsrv', process.execPath, '-e',
  "require('http').createServer((q,s)=>s.end(q.socket.remoteAddress.replace('::ffff:',''))).listen(8080,'0.0.0.0',()=>console.log('up'))"], { stdio: ['ignore', 'pipe', 'inherit'] });

function fetchFromClient() {
  return new Promise((resolve) => {
    execFile('ip', ['netns', 'exec', 'hcl', process.execPath, '-e',
      `require('http').get({host:'${SRV}',port:8080,timeout:4000,agent:false},(r)=>{let b='';r.on('data',(d)=>b+=d);r.on('end',()=>console.log(b))}).on('timeout',function(){this.destroy();console.log('ERR timeout')}).on('error',(e)=>console.log('ERR '+e.code))`],
    { timeout: 8000 }, (e, so) => resolve(String(so || '').trim() || 'ERR none'));
  });
}

/** Alles, was das Haus-Failover anfassen darf – vorher und nachher gleich. */
function snapshot(ns) {
  // iptables: nur Regeln und eigene Ketten (leere eingebaute Tabellen dürfen bleiben – legacy lädt sie beim ersten Zugriff)
  const save = IPT === 'iptables' ? 'iptables-save' : 'iptables-legacy-save';
  const ipt = nsx(ns, 'sh', ['-c', `GC_IPTABLES_BACKEND=${backendOf(ns)} ${save} 2>/dev/null || true`]).split('\n').filter((l) => /^-A /.test(l) || /^:GC_/.test(l)).sort().join('\n');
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
  g.run = `/run/gchouse/gw${k}`;
  const p = spawn('ip', ['netns', 'exec', g.ns, process.execPath, path.join(__dirname, 'house-node.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PATH: PATHX, GC_IPTABLES_BACKEND: backendOf(g.ns), GC_LIVE_IFACE: 'e0', GC_LIVE_LAN_IP: g.ip, GC_LIVE_CIDR: `${LAN}.0/24`, GC_LIVE_STATE: g.state, GC_HOUSE_RUN_DIR: g.run, GC_LIVE_FAST_TICK: '1000', LOG_LEVEL: 'warn' },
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
function house(k) {
  const g = GW[k];
  const other = Object.keys(GW).filter((x) => x !== k).map((x) => GW[x].ip);
  return { enabled: true, mode: 'on', gen: 1, vip: VIP, prefix: 24, vrid: 42, priority: g.prio, peers: other, auth: 'Abc12345', router: HOME, devices: [CLIENT], limitMb: 2048, dayLimitMb: 300, rateKbit: 0 };
}
const uplinkOf = (k) => ({ router: BACKUP, address: GW[k].up, prefix: 24 });
const keepalivedPid = (k) => { try { return Number(fs.readFileSync(path.join(GW[k].run, 'keepalived.pid'), 'utf8').trim()) || null; } catch (_e) { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_e) { return false; } };

(async () => {
  console.log(`keepalived: ${sh('sh', ['-c', 'keepalived --version 2>&1']).split('\n')[0] || '?'} · ${sh('sh', ['-c', `PATH=${PATHX} iptables -V`]).trim()}${backendOf(1) ? ` · Gateway 1: ${backendOf(1)}, Gateway 2: ${backendOf(2)}` : ''}`);
  await new Promise((r) => srv.stdout.once('data', r));
  const before = { 1: snapshot('hgw1'), 2: snapshot('hgw2') };
  for (const k of Object.keys(GW)) await startNode(k);
  assert.match(await fetchFromClient(), /^ERR /, 'ohne Router-Adresse kommt das Gerät nicht hinaus');

  // 1. Router-Adresse auf einem Gateway (nopreempt: in der Regel das mit der höheren Priorität), normaler Weg
  for (const k of Object.keys(GW)) assert.equal((await send(k, { cmd: 'apply', house: house(k), uplink: uplinkOf(k), failover: false })).ok, true);
  const M = await until('ein Gateway hält die Router-Adresse', async () => {
    for (const k of Object.keys(GW)) { const t = (await tel(k)).telemetry; if (t.role === 'master' && t.holds) return k; }
    return null;
  });
  const B = M === '1' ? '2' : '1';
  const nsM = GW[M].ns;
  const nsB = GW[B].ns;
  await until('das andere ist BACKUP', async () => (await tel(B)).telemetry.role === 'backup');
  assert.equal((await tel(B)).telemetry.holds, false, 'genau ein Gateway hält die Adresse');
  assert.equal(nsx(nsM, 'cat', ['/proc/sys/net/ipv4/ip_forward']).trim(), '1', 'ip_forward eingeschaltet');
  assert.equal(await until('Gerät → Server über den Heimrouter', async () => { const r = await fetchFromClient(); return r === '203.0.113.1' ? r : null; }), '203.0.113.1');
  const red = nsx(nsM, 'sh', ['-c', `${iptEnv(nsM)} iptables -w -n -v -x -L GC_HOUSE_OUT`]);
  assert.ok(/^\s*[1-9]\d*\s+\d+\s+DROP/m.test(red), `ICMP-Redirects verworfen:\n${red}`);
  assert.equal(nsx(nsM, 'ip', ['-4', 'rule', 'show']).includes('7309'), false, 'normal: keine Regeln der Tabelle haus');
  assert.equal(nsx(nsM, 'sh', ['-c', `${iptEnv(nsM)} iptables -w -t nat -S GC_HOUSE_NAT`]).includes('MASQUERADE'), false, 'normal: kein NAT');
  console.log(`ok 1 – Gateway ${M} hält die Router-Adresse (Priorität ${GW[M].prio}), das Gerät geht über den Heimrouter, Redirects verworfen`);

  // 2. Festnetz weg → Notleitung aktiv → Weg über LTE mit MASQUERADE
  nsx('hhome', 'ip', ['link', 'set', 'w0', 'down']);
  for (const k of Object.keys(GW)) await send(k, { cmd: 'uplink', failover: true });
  const t2 = Date.now();
  await until('MASTER: Weg LTE', async () => (await tel(M)).telemetry.path === 'lte');
  assert.equal(await until('Gerät → Server über LTE', async () => { const r = await fetchFromClient(); return r === '203.0.113.2' ? r : null; }), '203.0.113.2');
  console.log(`   Umschalten des Hauses nach ${((Date.now() - t2) / 1000).toFixed(1)} s (Takt 1 s; im Gateway ≤ 5 s nach der Notleitung)`);
  assert.ok(nsx(nsM, 'ip', ['-4', 'rule', 'show']).includes(`from ${CLIENT} iif e0 lookup 7310`), 'Regel der Tabelle haus');
  assert.ok(nsx(nsM, 'sh', ['-c', `${iptEnv(nsM)} iptables -w -t nat -S GC_HOUSE_NAT`]).includes('MASQUERADE'), 'NAT im Notbetrieb');
  await until('Zähler über LTE', async () => { await send(M, { cmd: 'tick' }); const t = (await tel(M)).telemetry; return t.bytes.today > 0 && t.devBytes[0] > 0; });
  assert.ok((await tel(M)).events.some((e) => e.kind === 'house_path' && e.path === 'lte'), 'Ereignis house_path lte');
  console.log('ok 2 – Festnetz weg: das Gerät geht über den Ersatzrouter (MASQUERADE), Zähler zählen');

  // 3. MASTER weg (Kabel gezogen) → das andere übernimmt
  nsx(nsM, 'ip', ['link', 'set', 'e0', 'down']);
  const t3 = Date.now();
  await until('BACKUP übernimmt die Router-Adresse', async () => { const t = (await tel(B)).telemetry; return t.role === 'master' && t.holds; }, 20_000);
  const took = (Date.now() - t3) / 1000;
  assert.equal(await until('Gerät → Server über das andere Gateway (LTE)', async () => { const r = await fetchFromClient(); return r === '203.0.113.2' ? r : null; }), '203.0.113.2');
  assert.ok((await tel(B)).events.some((e) => e.kind === 'house_role' && e.role === 'master'), 'Ereignis house_role master');
  console.log(`ok 3 – MASTER weg: Gateway ${B} hält die Router-Adresse nach ${took.toFixed(1)} s, das Gerät erreicht den Server weiter`);

  // 4. nopreempt: das alte MASTER kommt zurück und bleibt BACKUP
  nsx(nsM, 'ip', ['link', 'set', 'e0', 'up']);
  // der Kernel nimmt mit der Verbindung die Default-Route weg – wie der DHCP-Client/das System des Hosts sie wiederherstellen
  nsx(nsM, 'ip', ['route', 'replace', 'default', 'via', HOME, 'dev', 'e0']);
  await until('das alte MASTER wieder BACKUP', async () => (await tel(M)).telemetry.role === 'backup', 20_000);
  await sleep(4000);
  assert.equal((await tel(B)).telemetry.holds, true, 'das neue MASTER behält die Adresse (nopreempt)');
  assert.equal((await tel(M)).telemetry.holds, false);
  console.log(`ok 4 – Gateway ${M} zurück: bleibt BACKUP (nopreempt)`);

  // 5. Festnetz zurück → wieder über den Heimrouter
  nsx('hhome', 'ip', ['link', 'set', 'w0', 'up']);
  for (const k of Object.keys(GW)) await send(k, { cmd: 'uplink', failover: false });
  await until('MASTER: Weg Heimrouter', async () => (await tel(B)).telemetry.path === 'lan');
  assert.equal(await until('Gerät → Server über den Heimrouter', async () => { const r = await fetchFromClient(); return r === '203.0.113.1' ? r : null; }), '203.0.113.1');
  assert.equal(nsx(nsB, 'ip', ['-4', 'rule', 'show']).includes('7310'), false, 'Regeln weg');
  console.log('ok 5 – Festnetz zurück: wieder über den Heimrouter, Regeln und NAT weg');

  // 6. Abbruch: Prozess eines Gateways hart beendet, keepalived läuft weiter → neuer Start mit „aus“ räumt ab
  const pid1 = keepalivedPid(M);
  assert.ok(pid1 && alive(pid1), 'keepalived läuft');
  GW[M].proc.kill('SIGKILL');
  await sleep(500);
  assert.ok(alive(pid1), 'keepalived überlebt den harten Abbruch');
  await startNode(M);
  await send(M, { cmd: 'apply', house: undefined });
  await until('keepalived beendet', () => !alive(pid1), 10_000);
  assert.deepEqual(snapshot(nsM), before[M], 'nach Abbruch und „aus“ wie vorher');
  console.log(`ok 6 – Abbruch (Gateway ${M}): der nächste Start räumt alles ab (keepalived, Adresse, Regeln, Ketten, ip_forward)`);

  // 7. das MASTER ordentlich beenden (Adresse sofort abgegeben) und ausschalten
  const pid2 = keepalivedPid(B);
  await send(B, { cmd: 'stop' });
  assert.equal(alive(pid2), false, 'keepalived beendet');
  assert.equal(nsx(nsB, 'ip', ['-4', '-o', 'addr', 'show', 'dev', 'e0']).includes(`${VIP}/`), false, 'Router-Adresse abgegeben');
  await send(B, { cmd: 'apply', house: undefined });
  assert.deepEqual(snapshot(nsB), before[B], 'nach „aus“ wie vorher');
  console.log(`ok 7 – Gateway ${B} ordentlich beendet und ausgeschaltet: alles weg, ip_forward wie vorher`);

  for (const k of Object.keys(GW)) GW[k].proc.kill();
  srv.kill();
  console.log('Haus-Failover live: alles ok');
  process.exit(0);
})().catch((err) => {
  console.error('FEHLER:', err && err.stack ? err.stack : err);
  try {
    for (const k of Object.keys(GW)) {
      console.error(`gw${k}:`, nsx(GW[k].ns, 'ip', ['-4', '-o', 'addr', 'show', 'dev', 'e0']).trim().replace(/\s+/g, ' '));
      try { console.error(`gw${k} state:`, fs.readFileSync(path.join(GW[k].run, 'state'), 'utf8').trim()); } catch (_e) { console.error(`gw${k}: keine Meldung von keepalived (notify.sh lief nicht)`); }
      // lehnt keepalived die Skripte ab (enable_script_security)? Die Prüfung der Konfiguration sagt, warum
      console.error(nsx(GW[k].ns, 'sh', ['-c', `keepalived -t -l -f ${GW[k].run}/keepalived.conf 2>&1; ls -ldL / /usr /bin /usr/bin /bin/sh ${GW[k].run}; ls -l /bin/sh; true`]));
    }
  } catch (_e) { /* Diagnose */ }
  try { for (const k of Object.keys(GW)) if (GW[k].proc) GW[k].proc.kill(); srv.kill(); } catch (_e) { /* weg */ }
  try { for (const k of Object.keys(GW)) { const p = keepalivedPid(k); if (p) process.kill(p); } } catch (_e) { /* weg */ }
  process.exit(1);
});
