#!/usr/bin/env node
'use strict';

// Live-Test des Ausfallschutzes (DHCP-HA, docs/dhcp.md „Mit zwei oder mehr Gateways“) mit drei echten
// Kea-Instanzen (primary, standby, backup) in eigenen Netz-Namensräumen – NUR als root in eigenem Netz- und
// Mount-Namensraum ausführen:
//
//   sudo unshare -nm node tests/live/dhcp-ha-live.js
//
// Braucht kea-dhcp4 mit libdhcp_ha.so und libdhcp_lease_cmds.so und busybox (udhcpc). Jedes Gateway läuft
// als eigener Prozess (tests/live/dhcp-ha-node.js: Gateway-Seite + Dienst dhcp) in seinem Namensraum; dieses
// Programm spielt den Server (verteilt Rollen und Zertifikate wie services/homeDhcp.js).
//
// Aufbau (RFC 5737): Brücke br0 mit 198.51.100.30 (Beobachter), Heimrouter 198.51.100.1 (ohne DHCP),
// Gateway A 198.51.100.20, B 198.51.100.21, C 198.51.100.22, ein Gerät (udhcpc).
//
// Geprüft:
//   1. Schritt 3: A vergibt allein, ein Gerät bekommt eine Adresse.
//   2. Ausfallschutz eingeschaltet, Zertifikate noch unbekannt: A vergibt weiter allein, B und C halten Kea aus;
//      alle melden ihr Zertifikat (nie den Schlüssel).
//   3. Zertifikate verteilt: A startet mit dem HA-Hook neu (partner-down), die Lease aus Schritt 3 bleibt.
//   4. B und C kommen dazu: B gleicht ab (hot-standby), C wird backup; B hat die Lease aus Schritt 3.
//   5. Steuerkanal: ohne Zertifikat und mit fremdem Zertifikat abgelehnt; mit Partner-Zertifikat nur
//      ha-heartbeat, config-get abgelehnt (restrict-commands).
//   6. Neues Gerät: Lease bei A, B und C (Abgleich).
//   7. A fällt aus: B übernimmt (partner-down), ein Gerät bekommt die Adresse von B.
//   8. A kommt zurück: Abgleich, A hat die Lease aus der Zeit ohne ihn, beide wieder hot-standby.
//   Vorab: der Selbsttest-Baustein dhcpHa mit dem echten Kea (Hook ladbar, Port frei).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const assert = require('node:assert/strict');
const readline = require('node:readline');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { makeSelfSigned } = require('../../src/cache/selfsigned');
const { runGuarded } = require('../../src/platform/guard');
const P = require('../../src/platform/probes');

const CIDR = '198.51.100.0/24';
const ROUTER = '198.51.100.1';
const OBSERVER = '198.51.100.30';
const PORT = 8647;
const GW = {
  a: { ip: '198.51.100.20', name: 'gw-a' },
  b: { ip: '198.51.100.21', name: 'gw-b' },
  c: { ip: '198.51.100.22', name: 'gw-c' },
};

function sh(cmd, args) { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`Zeitüberschreitung: ${label}`);
    await sleep(300);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-ha-live-'));
// GC_LIVE_KEA: anderes Kea-Programm (z. B. ein Wrapper für eine andere Kea-Version), das sich selbst um die Rechte kümmert
let keaBin = process.env.GC_LIVE_KEA || sh('sh', ['-c', 'command -v kea-dhcp4']).trim();
let restricted = !!process.env.GC_LIVE_KEA;
if (!process.env.GC_LIVE_KEA) try {
  const sp = sh('sh', ['-c', 'command -v setpriv']).trim();
  const wrap = path.join(tmp, 'kea-dhcp4');
  fs.writeFileSync(wrap, `#!/bin/sh\nexec ${sp} --inh-caps=-all --bounding-set=-all,+net_raw,+net_bind_service -- ${keaBin} "$@"\n`, { mode: 0o755 });
  keaBin = wrap;
  restricted = true;
} catch (_e) { /* ohne setpriv */ }

// ─── Netz ────────────────────────────────────────────────────────────────
sh('mount', ['-t', 'sysfs', 'none', '/sys']);
fs.mkdirSync('/run/netns', { recursive: true });
sh('mount', ['-t', 'tmpfs', 'none', '/run/netns']);
// Laufzeit-Ordner von Kea (kurze Socket-Pfade); GC_LIVE_RUN: schon vorbereitet (Wrapper)
if (!process.env.GC_LIVE_RUN) {
  fs.mkdirSync('/run/gcha', { recursive: true });
  sh('mount', ['-t', 'tmpfs', '-o', 'mode=0755', 'none', '/run/gcha']);
}
sh('ip', ['link', 'set', 'lo', 'up']);
sh('ip', ['link', 'add', 'br0', 'type', 'bridge']);
sh('ip', ['link', 'set', 'br0', 'type', 'bridge', 'forward_delay', '0']);
sh('ip', ['link', 'set', 'br0', 'up']);
sh('ip', ['addr', 'add', `${OBSERVER}/24`, 'dev', 'br0']);
const nets = [['gcfx', ROUTER], ['gccl', null], ...Object.keys(GW).map((k) => [`gw${k}`, GW[k].ip])];
for (const [ns, ip] of nets) {
  const outer = `v${ns}`.slice(0, 15);
  sh('ip', ['netns', 'add', ns]);
  sh('ip', ['link', 'add', outer, 'type', 'veth', 'peer', 'name', 'e0']);
  sh('ip', ['link', 'set', 'e0', 'netns', ns]);
  sh('ip', ['link', 'set', outer, 'master', 'br0']);
  sh('ip', ['link', 'set', outer, 'up']);
  sh('ip', ['netns', 'exec', ns, 'ip', 'link', 'set', 'lo', 'up']);
  sh('ip', ['netns', 'exec', ns, 'ip', 'link', 'set', 'e0', 'up']);
  if (ip) sh('ip', ['netns', 'exec', ns, 'ip', 'addr', 'add', `${ip}/24`, 'dev', 'e0']);
  if (ip && ns !== 'gcfx') sh('ip', ['netns', 'exec', ns, 'ip', 'route', 'add', 'default', 'via', ROUTER, 'dev', 'e0']);
}

// ─── Gerät ───────────────────────────────────────────────────────────────
const script = path.join(tmp, 'udhcpc.sh');
fs.writeFileSync(script, `#!/bin/sh\n[ "$1" = bound ] || exit 0\necho "ip=$ip lease=$lease serverid=$serverid" >"${tmp}/lease.txt"\n`, { mode: 0o755 });
function client(mac) {
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'e0', 'down']);
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'e0', 'address', mac]);
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'e0', 'up']);
  try { fs.unlinkSync(path.join(tmp, 'lease.txt')); } catch (_e) { /* keine */ }
  return new Promise((resolve) => {
    execFile('ip', ['netns', 'exec', 'gccl', 'busybox', 'udhcpc', '-i', 'e0', '-n', '-q', '-f', '-t', '10', '-T', '2', '-s', script], { timeout: 60_000 }, () => {
      let t = '';
      try { t = fs.readFileSync(path.join(tmp, 'lease.txt'), 'utf8'); } catch (_e) { t = ''; }
      resolve(Object.fromEntries(t.trim().split(' ').filter(Boolean).map((kv) => kv.split('='))));
    });
  });
}

// ─── Gateways (je ein Prozess im eigenen Namensraum) ─────────────────────
for (const k of Object.keys(GW)) {
  GW[k].dir = path.join(tmp, `gc-dhcp-${k}`);
  GW[k].run = `/run/gcha/${k}`;
  fs.mkdirSync(GW[k].dir, { recursive: true, mode: 0o700 });
  GW[k].posts = [];
  GW[k].cert = null;
}
function startNode(k) {
  const g = GW[k];
  const p = spawn('ip', ['netns', 'exec', `gw${k}`, process.execPath, path.join(__dirname, 'dhcp-ha-node.js'), g.name, g.ip, CIDR, ROUTER, g.dir, g.run, keaBin], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, GC_DHCP_HA_TEST_TIMING: '2000,6000' },
  });
  g.proc = p;
  readline.createInterface({ input: p.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch (_e) { return; }
    if (m.post) {
      g.posts.push(m.post);
      if (m.post.ha && m.post.ha.cert) {
        assert.ok(!/PRIVATE KEY/.test(JSON.stringify(m.post)), 'nie ein Schlüssel im Bericht');
        g.cert = m.post.ha.cert;
      }
    }
  });
  return new Promise((r) => { p.stdout.once('data', r); });
}
function apply(k, f) { GW[k].proc.stdin.write(JSON.stringify({ apply: f }) + '\n'); }
const st = (k) => { try { return JSON.parse(fs.readFileSync(path.join(GW[k].dir, 'state.json'), 'utf8')); } catch (_e) { return {}; } };
const haState = (k) => (st(k).ha || {}).state || null;
const leaseFile = (k) => { try { return fs.readFileSync(path.join(GW[k].dir, 'leases', 'kea-leases4.csv'), 'utf8'); } catch (_e) { return ''; } };
const events = (k) => (st(k).events || []);

// „Server“: features.dhcp je Gateway – wie services/homeDhcp.js (Zertifikate der Partner, pending)
let gen = 1;
function features(k, roles) {
  const f = {
    mode: 'on', gen, subnet: CIDR, router: ROUTER, self: GW[k].ip, range: { start: '198.51.100.100', end: '198.51.100.199' }, excludes: [],
    leaseKnownS: 259200, leaseNewS: 3600, dns: { mode: 'router' }, reservations: [],
  };
  if (!roles) return f;
  const members = Object.entries(roles);
  const allCerts = members.every(([m]) => GW[m].cert);
  const primaryLive = ['partner-down', 'hot-standby', 'ready', 'syncing'].includes(haState('a')) && (st('a').ha || {}).active;
  const role = roles[k];
  const pending = !allCerts || (role !== 'primary' && !primaryLive);
  f.ha = { role, port: PORT, pending, peers: members.map(([m, r]) => ({ name: GW[m].name, ip: GW[m].ip, role: r, cert: GW[m].cert })) };
  return f;
}

// Der Server (Kea) wird IMMER geprüft – gegen die ausdrücklich übergebene Vertrauensliste (`ca`). Die Proben
// unterscheiden sich nur im Client-Zertifikat (keins, fremdes, das des Partners).
function tlsReq(ip, body, { ca, cert, key }) {
  assert.ok(ca, 'ohne Vertrauensliste keine Anfrage');
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = https.request({ host: ip, port: PORT, method: 'POST', path: '/', agent: false, timeout: 4000, ca, ...(cert ? { cert, key } : {}),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { const j = JSON.parse(b); resolve({ ok: true, json: Array.isArray(j) ? j[0] : j }); } catch (_e) { resolve({ ok: true, json: null }); } });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.end(data);
  });
}

(async () => {
  console.log(`Kea: ${sh(keaBin, ['-v']).trim()}${restricted ? ' (nur NET_RAW + NET_BIND_SERVICE)' : ''}`);
  // 0. Selbsttest dhcpHa (echtes kea-dhcp4 -t mit dem HA-Hook) auf der Brücke des Beobachters
  const exec = (bin, args) => new Promise((r) => execFile(bin === 'kea-dhcp4' ? keaBin : bin, args, { timeout: 15_000 }, (e, so, se) => r({ ok: !e, stdout: so || '', stderr: se || '' })));
  const probe = await runGuarded((ctx) => P.dhcpHa(ctx, { lan: { iface: 'br0', lanIp: OBSERVER, cidr: CIDR }, clockProbe: async () => ({ date: Date.now() }) }), { exec, timeoutMs: 20_000 });
  assert.equal(probe.ok, true, `Selbsttest dhcpHa: ${JSON.stringify(probe)}`);
  assert.deepEqual([probe.hook, probe.port, probe.clock], [true, 'free', 'ok']);
  console.log('ok – Selbsttest dhcpHa: Hook ladbar, Port 8647 frei, Uhrzeit ok');

  for (const k of Object.keys(GW)) await startNode(k);

  // 1. Schritt 3: A vergibt allein
  apply('a', features('a', null));
  await until('A vergibt (Schritt 3)', () => st('a').state === 'running');
  let l = await client('02:00:00:00:00:31');
  assert.equal(l.serverid, GW.a.ip, 'Adresse von A');
  const lease1 = l.ip;
  console.log(`ok – Schritt 3: A vergibt allein (${lease1})`);

  // 2. Ausfallschutz an, Zertifikate noch unbekannt
  const roles = { a: 'primary', b: 'standby', c: 'backup' };
  for (const k of Object.keys(GW)) apply(k, features(k, roles));
  await until('alle Zertifikate gemeldet', () => Object.values(GW).every((g) => g.cert), 60_000);
  await sleep(2500);
  assert.equal(st('a').state, 'running', 'A vergibt weiter');
  assert.ok(!events('a').some((e) => e.kind === 'reconfigured' && e.restart), 'A ohne Neustart, solange etwas fehlt');
  for (const k of ['b', 'c']) {
    await until(`${k}: vorbereitet, Kea aus (pending)`, () => st(k).state === 'prepared', 30_000);
    assert.equal(st(k).kea.running, false);
  }
  for (const k of Object.keys(GW)) {
    const key = fs.statSync(path.join(GW[k].dir, 'ha', 'key.pem'));
    assert.equal(key.mode & 0o077, 0, 'Schlüssel nur für den Besitzer lesbar');
  }
  console.log('ok – pending: A vergibt allein weiter, B und C warten; Zertifikate gemeldet, Schlüssel bleiben');

  // 3. Zertifikate verteilt: A mit HA-Hook (Partner fehlt noch → partner-down), Lease aus Schritt 3 bleibt
  gen += 1;
  apply('a', features('a', roles));
  await until('A mit HA-Hook', () => (st('a').ha || {}).active && haState('a') === 'partner-down', 60_000);
  assert.ok(events('a').some((e) => e.kind === 'reconfigured' && e.restart), 'neu gestartet (neue HA-Form)');
  assert.ok(leaseFile('a').includes(lease1), 'Lease aus Schritt 3 erhalten');
  console.log('ok – A läuft mit dem HA-Hook (partner-down), Leases erhalten');

  // 4. B und C dazu
  for (const k of ['b', 'c']) apply(k, features(k, roles));
  await until('A und B hot-standby, C backup', () => haState('a') === 'hot-standby' && haState('b') === 'hot-standby' && haState('c') === 'backup', 90_000);
  assert.ok(leaseFile('b').includes(lease1), 'B hat die Lease aus Schritt 3 (Abgleich)');
  assert.ok(events('b').some((e) => e.kind === 'ha_state' && e.state === 'syncing') || events('b').some((e) => e.kind === 'ha_state' && e.state === 'ready'), 'B hat abgeglichen');
  await until('Herzschlag B → A mit Uhrzeit', () => { const b = (st('b').ha || {}).beat; return b && b.ok && Number.isFinite(b.skewS); }, 30_000);
  assert.ok(Math.abs(st('b').ha.beat.skewS) < 5, 'Uhrzeit synchron');
  console.log('ok – hot-standby: A primär, B Standby mit allen Leases, C backup; Herzschlag mit Uhrzeit');
  // pids_limit 32 des Dienstes dhcp (compose): Kea mit Multi-Threading + Node (hier sogar mit Gateway-Seite)
  const tasks = sh('ip', ['netns', 'pids', 'gwb']).trim().split(/\s+/).filter(Boolean).reduce((n, pid) => { try { return n + fs.readdirSync(`/proc/${pid}/task`).length; } catch (_e) { return n; } }, 0);
  console.log(`   Threads im Namensraum von B (Kea + Node): ${tasks}`);
  assert.ok(tasks <= 32, 'passt in pids_limit 32 des Dienstes dhcp');

  // 5. Steuerkanal
  const bTls = { ca: fs.readFileSync(path.join(GW.b.dir, 'ha', 'peers.pem')), cert: fs.readFileSync(path.join(GW.b.dir, 'ha', 'cert.pem')), key: fs.readFileSync(path.join(GW.b.dir, 'ha', 'key.pem')) };
  // A wird gegen sein eigenes, vom „Server“ verteiltes Zertifikat geprüft; die Ablehnung kommt von A (Client-Zertifikat)
  const caA = GW.a.cert;
  const serverSide = (e) => !/SELF_SIGNED|UNABLE_TO_VERIFY|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME/.test(String(e));
  let r = await tlsReq(GW.a.ip, { command: 'ha-heartbeat', service: ['dhcp4'] }, { ca: caA });
  assert.equal(r.ok, false, `ohne Client-Zertifikat abgelehnt (${r.error})`);
  assert.ok(serverSide(r.error), `abgelehnt von Kea, nicht von der Prüfung des Servers (${r.error})`);
  const foreign = makeSelfSigned({ commonName: 'fremd', altNames: [{ ip: OBSERVER }], clientAuth: true });
  r = await tlsReq(GW.a.ip, { command: 'ha-heartbeat', service: ['dhcp4'] }, { ca: caA, cert: foreign.cert, key: foreign.key });
  assert.equal(r.ok, false, `fremdes Zertifikat abgelehnt (${r.error})`);
  assert.ok(serverSide(r.error), `abgelehnt von Kea (${r.error})`);
  r = await tlsReq(GW.a.ip, { command: 'ha-heartbeat', service: ['dhcp4'] }, bTls);
  assert.ok(r.ok && r.json && r.json.result === 0, 'Partner-Zertifikat: ha-heartbeat');
  r = await tlsReq(GW.a.ip, { command: 'config-get', service: ['dhcp4'] }, bTls);
  assert.ok(r.ok && r.json && r.json.result !== 0, 'config-get abgelehnt (restrict-commands)');
  console.log('ok – Steuerkanal: nur mit Partner-Zertifikat, nur Befehle des Abgleichs');

  // 6. Neues Gerät: Lease bei allen dreien
  l = await client('02:00:00:00:00:32');
  assert.equal(l.serverid, GW.a.ip, 'der primary antwortet');
  const lease2 = l.ip;
  await until('Lease bei B und C', () => leaseFile('b').includes(lease2) && leaseFile('c').includes(lease2), 20_000);
  console.log(`ok – neues Gerät (${lease2}): Lease sofort bei Standby und backup`);

  // 7. A fällt aus
  for (const pid of sh('ip', ['netns', 'pids', 'gwa']).trim().split(/\s+/).filter(Boolean)) { try { process.kill(Number(pid), 'SIGKILL'); } catch (_e) { /* weg */ } }
  await until('B übernimmt', () => haState('b') === 'partner-down', 60_000);
  assert.ok(events('b').some((e) => e.kind === 'ha_state' && e.state === 'partner-down'), 'Ereignis partner-down');
  l = await client('02:00:00:00:00:33');
  assert.equal(l.serverid, GW.b.ip, 'B vergibt jetzt');
  const lease3 = l.ip;
  assert.ok(leaseFile('c').includes(lease3) || await until('Lease bei C', () => leaseFile('c').includes(lease3), 20_000), 'backup bekommt die Lease von B');
  console.log(`ok – A aus: B übernimmt (partner-down) und vergibt ${lease3}`);

  // 8. A kommt zurück (startet mit dem letzten Wunsch aus dem Volume)
  await startNode('a');
  apply('a', features('a', roles));
  await until('beide wieder hot-standby', () => haState('a') === 'hot-standby' && haState('b') === 'hot-standby', 90_000);
  assert.ok(leaseFile('a').includes(lease3), 'A hat die Lease aus der Zeit ohne ihn (Abgleich)');
  assert.ok(events('b').some((e) => e.kind === 'ha_state' && e.state === 'hot-standby' && e.prev === 'partner-down'), 'B: Partner wieder da');
  l = await client('02:00:00:00:00:34');
  assert.equal(l.serverid, GW.a.ip, 'A antwortet wieder');
  console.log('ok – A zurück: Abgleich, A antwortet wieder, B Standby');

  for (const g of Object.values(GW)) { try { g.proc.kill('SIGTERM'); } catch (_e) { /* weg */ } }
  await sleep(2000);
  console.log('dhcp-ha-live: alles ok');
  process.exit(0);
})().catch(async (err) => {
  console.error(err);
  for (const k of Object.keys(GW)) {
    try { const s = st(k); console.error(k, JSON.stringify({ state: s.state, reason: s.reason, detail: s.detail, ha: s.ha, events: (s.events || []).slice(-8) })); } catch (_e) { /* kein Zustand */ }
  }
  for (const g of Object.values(GW)) { try { g.proc.kill('SIGKILL'); } catch (_e) { /* weg */ } }
  process.exit(1);
});
