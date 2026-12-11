#!/usr/bin/env node
'use strict';

// Live-Test der DHCP-Rolle (docs/dhcp.md) mit dem echten Kea und einem echten DHCP-Client – NUR in
// eigenem Netz- und Mount-Namensraum als root ausführen (legt Schnittstellen und Namensräume an):
//
//   sudo unshare -nm node tests/live/dhcp-live.js
//
// Braucht kea-dhcp4 und busybox (udhcpc). Mit `setpriv` läuft Kea nur mit NET_RAW und
// NET_BIND_SERVICE – wie im Dienst dhcp der compose-Datei.
//
// Aufbau (alle Adressen RFC 5737):
//   Gateway (dieser Namensraum): Brücke br0 198.51.100.20/24, Default über 198.51.100.1
//   Heimrouter (Namensraum gcfx): f0 198.51.100.1/24 – ein kleiner DHCP-Dienst, an- und abschaltbar
//   Gerät (Namensraum gccl): c0 – udhcpc
//
// Geprüft: Vorbereiten sieht den DHCP des Heimrouters (Gegenprobe des Wächters); „an“ startet Kea
// nicht, solange er antwortet; ohne ihn startet Kea, das Gerät bekommt Adresse, Router, DNS und die
// richtige Lease-Zeit (reserviert 3 Tage, neu 12 h); Leases kommen beim Gateway an; ein fremder Server
// im Betrieb ist ein Alarm (Kea läuft weiter); nach einem Absturz blockiert ein fremder Server den
// Neustart; „aus“ stoppt Kea sauber (Port 67 frei, Lease-Datei bleibt).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { DhcpSupervisor } = require('../../src/dhcp/supervisor');
const { DhcpManager } = require('../../src/dhcp/manager');
const { addressMode } = require('../../src/platform/address');
const sys = require('../../src/platform/sys');

const SELF = '198.51.100.20';
const ROUTER = '198.51.100.1';
const CIDR = '198.51.100.0/24';
const RESERVED_MAC = '02:00:00:00:00:51';
const RESERVED_IP = '198.51.100.51';
const NEW_MAC = '02:00:00:00:00:77';

function sh(cmd, args) { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`Zeitüberschreitung: ${label}`);
    await sleep(200);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dhcp-live-'));
const DIR = path.join(tmp, 'gc-dhcp');
const RUN = path.join(tmp, 'run-kea');
const STATE = path.join(tmp, 'state');
fs.mkdirSync(DIR, { mode: 0o700 });
fs.mkdirSync(STATE);

// Kea nur mit den Rechten des Dienstes dhcp (wenn setpriv da ist)
let keaBin = sh('sh', ['-c', 'command -v kea-dhcp4']).trim();
let restricted = false;
try {
  const sp = sh('sh', ['-c', 'command -v setpriv']).trim();
  const wrap = path.join(tmp, 'kea-dhcp4');
  fs.writeFileSync(wrap, `#!/bin/sh\nexec ${sp} --inh-caps=-all --bounding-set=-all,+net_raw,+net_bind_service -- ${keaBin} "$@"\n`, { mode: 0o755 });
  keaBin = wrap;
  restricted = true;
} catch (_e) { /* ohne setpriv: volle Rechte */ }

// ─── Netz ────────────────────────────────────────────────────────────────
sh('mount', ['-t', 'sysfs', 'none', '/sys']);
// Namensräume nur in diesem Mount-Namensraum (nichts bleibt auf dem Rechner)
fs.mkdirSync('/run/netns', { recursive: true });
sh('mount', ['-t', 'tmpfs', 'none', '/run/netns']);
sh('ip', ['link', 'set', 'lo', 'up']);
sh('ip', ['link', 'add', 'br0', 'type', 'bridge']);
sh('ip', ['link', 'set', 'br0', 'up']);
sh('ip', ['addr', 'add', `${SELF}/24`, 'dev', 'br0']);
for (const [ns, inner, outer] of [['gcfx', 'f0', 'vfx'], ['gccl', 'c0', 'vcl']]) {
  sh('ip', ['netns', 'add', ns]);
  sh('ip', ['link', 'add', outer, 'type', 'veth', 'peer', 'name', inner]);
  sh('ip', ['link', 'set', inner, 'netns', ns]);
  sh('ip', ['link', 'set', outer, 'master', 'br0']);
  sh('ip', ['link', 'set', outer, 'up']);
  sh('ip', ['netns', 'exec', ns, 'ip', 'link', 'set', 'lo', 'up']);
  sh('ip', ['netns', 'exec', ns, 'ip', 'link', 'set', inner, 'up']);
}
sh('ip', ['netns', 'exec', 'gcfx', 'ip', 'addr', 'add', `${ROUTER}/24`, 'dev', 'f0']);
// Antworten an 255.255.255.255 brauchen eine Route (wie auf jedem Router)
sh('ip', ['netns', 'exec', 'gcfx', 'ip', 'route', 'add', 'default', 'dev', 'f0']);
sh('ip', ['route', 'add', 'default', 'via', ROUTER, 'dev', 'br0']);
sh('ip', ['link', 'set', 'br0', 'type', 'bridge', 'forward_delay', '0']);

// ─── fremder DHCP-Dienst (Heimrouter): beantwortet DISCOVER mit OFFER, INFORM mit ACK ─────────────
const RESPONDER = `
const dgram = require('node:dgram');
const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
s.on('message', (m) => {
  if (m[0] !== 1 || m.length < 244) return;
  const t = m[242] === 1 ? 2 : 5;
  const r = Buffer.alloc(300);
  r[0] = 2; r[1] = 1; r[2] = 6; m.copy(r, 4, 4, 8); m.copy(r, 10, 10, 12); m.copy(r, 28, 28, 34);
  if (t === 2) Buffer.from([198, 51, 100, 222]).copy(r, 16);
  r.writeUInt32BE(0x63825363, 236);
  Buffer.from([53, 1, t, 54, 4, 198, 51, 100, 1, 255]).copy(r, 240);
  s.send(r, 68, '255.255.255.255');
});
s.bind(67, '0.0.0.0', () => { s.setBroadcast(true); process.stdout.write('ready\\n'); });
`;
let responder = null;
async function routerDhcp(on) {
  if (on && !responder) {
    responder = spawn('ip', ['netns', 'exec', 'gcfx', process.execPath, '-e', RESPONDER], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => responder.stdout.once('data', r));
  } else if (!on && responder) {
    const p = responder;
    responder = null;
    p.kill('SIGTERM');
    await new Promise((r) => p.once('exit', r));
  }
}

// ─── Gerät: udhcpc im Namensraum gccl ────────────────────────────────────
const script = path.join(tmp, 'udhcpc.sh');
fs.writeFileSync(script, `#!/bin/sh\n[ "$1" = bound ] || exit 0\necho "ip=$ip router=$router dns=$dns lease=$lease serverid=$serverid" >"${tmp}/lease.txt"\n`, { mode: 0o755 });
function client(mac) {
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'c0', 'down']);
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'c0', 'address', mac]);
  sh('ip', ['netns', 'exec', 'gccl', 'ip', 'link', 'set', 'c0', 'up']);
  try { fs.unlinkSync(path.join(tmp, 'lease.txt')); } catch (_e) { /* keine */ }
  return new Promise((resolve) => {
    execFile('ip', ['netns', 'exec', 'gccl', 'busybox', 'udhcpc', '-i', 'c0', '-n', '-q', '-f', '-t', '8', '-T', '2', '-s', script], { timeout: 40_000 }, () => {
      let t = '';
      try { t = fs.readFileSync(path.join(tmp, 'lease.txt'), 'utf8'); } catch (_e) { t = ''; }
      resolve(Object.fromEntries(t.trim().split(' ').filter(Boolean).map((kv) => kv.split('='))));
    });
  });
}

// ─── Gateway-Seite und Dienst dhcp ───────────────────────────────────────
const posts = [];
const lan = () => ({ iface: 'br0', lanIp: SELF, cidr: CIDR });
const mgr = new DhcpManager({
  reporter: { post: async (p, body) => { posts.push({ p, body }); return { ok: true, status: 200 }; } },
  stateDir: STATE, dir: DIR, lan, homeRouter: () => ROUTER, macOf: (i) => sys.macOf(i),
  addressCheck: () => addressMode({ exec: (b, a) => new Promise((r) => execFile(b, a, (e, so) => r({ ok: !e, stdout: so || '' }))), sys, lan: lan(), runtime: 'container', recheckMs: 10 }),
});
const sup = new DhcpSupervisor({ dir: DIR, keaBin, runDir: RUN, tickMs: 250, recheckMs: 1000, watchMs: 2500, startGraceMs: 1500, log: () => {} });
const features = (mode, gen, extra = {}) => ({
  mode, gen, subnet: CIDR, router: ROUTER, self: SELF,
  range: { start: '198.51.100.100', end: '198.51.100.199' }, excludes: [{ start: '198.51.100.150', end: '198.51.100.159' }],
  leaseKnownS: 259200, leaseNewS: 43200, dns: { mode: 'self' },
  reservations: [{ mac: RESERVED_MAC, ip: RESERVED_IP, name: 'Fernseher' }], ...extra,
});
const st = () => JSON.parse(fs.readFileSync(path.join(DIR, 'state.json'), 'utf8'));
const kinds = () => st().events.map((e) => e.kind);
const port67 = () => sys.udpPortBound(67);

(async () => {
  console.log(`Kea: ${keaBin}${restricted ? ' (nur NET_RAW + NET_BIND_SERVICE)' : ''}`);
  sup.start();
  await routerDhcp(true);

  // 1. Vorbereiten: der Wächter sieht den DHCP des Heimrouters (Gegenprobe), Kea bleibt aus
  await mgr.apply(features('prepare', 1));
  assert.equal(mgr.problem, null, 'feste Adresse erkannt, Einstellungen geschrieben');
  await until('vorbereitet, Heimrouter gesehen', () => st().state === 'prepared' && st().foreign.seen === true);
  assert.equal(st().foreign.servers[0].router, true, 'der fremde Server ist der Heimrouter');
  assert.equal(port67(), false, 'Kea läuft nicht');
  console.log('ok – vorbereitet: Heimrouter-DHCP gesehen, Kea aus');

  // 2. „an“, solange der Heimrouter noch vergibt: Kea startet nicht, kein Alarm (Umstellung)
  await mgr.apply(features('on', 2));
  await until('wartet auf den Heimrouter', () => st().state === 'waiting_foreign');
  await sleep(1500);
  assert.equal(port67(), false, 'Kea startet nicht, solange ein anderer DHCP-Server antwortet');
  assert.ok(!kinds().includes('foreign'), 'beim Umstellen kein Alarm');
  console.log('ok – an, Heimrouter vergibt noch: Kea wartet');

  // 3. Heimrouter-DHCP aus → Kea startet
  await routerDhcp(false);
  await until('Kea läuft', () => st().state === 'running');
  assert.ok(kinds().includes('started'));
  assert.equal(port67(), true);
  console.log('ok – Heimrouter aus: Kea gestartet');

  // 4. Geräte bekommen Adressen: reserviert (3 Tage) und neu (12 h), Router und DNS
  let l = await client(RESERVED_MAC);
  assert.equal(l.ip, RESERVED_IP, 'Reservierung');
  assert.equal(l.router, ROUTER, 'Router = Heimrouter');
  assert.equal(l.dns, SELF, 'DNS = DNS-Filter dieses Gateways');
  assert.equal(l.lease, '259200', 'bekannt: 3 Tage');
  assert.equal(l.serverid, SELF);
  l = await client(NEW_MAC);
  const n = Number(l.ip.split('.')[3]);
  assert.ok(n >= 100 && n <= 199 && !(n >= 150 && n <= 159), `Adresse aus dem Bereich ohne Ausnahmen: ${l.ip}`);
  assert.equal(l.lease, '43200', 'neu: 12 h');
  console.log(`ok – Geräte versorgt: ${RESERVED_IP} (3 Tage), ${l.ip} (12 h)`);

  // 5. Leases beim Gateway und im Bericht
  await until('Leases gelesen', () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'leases.json'), 'utf8')).active >= 2; } catch (_e) { return false; } }, 40_000);
  await mgr.tick();
  const tel = mgr.telemetry();
  assert.equal(tel.state, 'running');
  assert.ok(tel.leases.active >= 2 && tel.leases.sinceStart >= 2);
  assert.ok(posts.some((x) => x.body.leases && x.body.leases.list.some((y) => y.ip === RESERVED_IP && y.mac === RESERVED_MAC)), 'Leases an den Server');
  assert.ok(posts.some((x) => x.body.events.some((e) => e.kind === 'started')), 'Ereignis started an den Server');
  console.log('ok – Leases und Ereignisse beim Server');

  // 6. Fremder DHCP-Server im Betrieb: Alarm, Kea läuft weiter; weg → Entwarnung
  await routerDhcp(true);
  await until('fremder Server erkannt', () => kinds().includes('foreign'), 20_000);
  assert.equal(st().state, 'running');
  assert.equal(port67(), true, 'Kea läuft weiter');
  await routerDhcp(false);
  await until('Entwarnung', () => kinds().includes('foreign_clear'), 20_000);
  console.log('ok – fremder Server im Betrieb: Alarm, Kea läuft weiter, Entwarnung');

  // 7. Absturz von Kea, fremder Server antwortet: kein Neustart (blocked_foreign), ohne ihn wieder an
  await routerDhcp(true);
  const pid = sup.proc && sup.proc.child ? sup.proc.child.pid : 0;
  assert.ok(pid > 1, 'PID von Kea');
  process.kill(pid, 'SIGKILL');
  await until('Absturz gemeldet', () => kinds().includes('failed'));
  await until('Neustart blockiert', () => st().state === 'blocked_foreign', 20_000);
  assert.equal(port67(), false);
  await routerDhcp(false);
  await until('wieder gestartet', () => st().state === 'running', 30_000);
  console.log('ok – Absturz: Neustart erst, als kein fremder Server mehr antwortete');

  // 8. Neuer Stand im Betrieb (Lease-Zeit neu 1 h): Kea lädt neu, ohne Leases zu verlieren
  await mgr.apply(features('on', 3, { leaseNewS: 3600 }));
  await until('neu geladen', () => kinds().includes('reconfigured'));
  await sleep(1000);
  l = await client('02:00:00:00:00:78');
  assert.equal(l.lease, '3600');
  console.log('ok – neuer Stand ohne Neustart übernommen');

  // 9. Rückfall: Rolle aus → Kea sauber gestoppt, Port 67 frei, Leases bleiben in der Datei
  await mgr.apply(undefined);
  await until('gestoppt', () => st().state === 'idle' && kinds().includes('stopped'));
  assert.equal(port67(), false);
  assert.ok(fs.readFileSync(path.join(DIR, 'leases', 'kea-leases4.csv'), 'utf8').includes(RESERVED_IP), 'Lease-Datei bleibt');
  console.log('ok – Rückfall: Kea gestoppt, Lease-Datei erhalten');

  await sup.stop();
  mgr.stop();
  console.log('dhcp-live: alles ok');
  process.exit(0);
})().catch(async (err) => {
  console.error(err);
  try { console.error(JSON.stringify(st(), null, 1)); } catch (_e) { /* kein Zustand */ }
  try { await routerDhcp(false); } catch (_e) { /* weg */ }
  try { await sup.stop(); } catch (_e) { /* weg */ }
  process.exit(1);
});
