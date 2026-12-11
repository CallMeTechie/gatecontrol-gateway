'use strict';

// DHCP-Hochverfügbarkeit (Schritt 4 „DHCP-HA“, docs/dhcp.md „Mit zwei oder mehr Gateways“; Vertrag im
// Server docs/feature-home-dhcp.md „Ausfallschutz“). Zwei Gateways teilen sich die Adressvergabe mit dem
// HA-Hook von ISC Kea (libdhcp_ha) im Modus hot-standby: der primary antwortet, der standby bekommt jede
// Lease und übernimmt, wenn der primary schweigt; ein drittes Gateway hält als backup eine Lease-Kopie und
// springt NICHT von selbst ein (nur über den Knopf im Portal).
//
// Abgleich der Leases: direkt zwischen den Kea-Prozessen (HA+MT, „http-dedicated-listener“) über HTTPS auf
// der LAN-Adresse, Port 8647. Gegenseitiges TLS: jedes Gateway erzeugt sein eigenes Schlüsselpaar (der
// private Schlüssel verlässt das Gateway nie), der Server verteilt nur die öffentlichen Zertifikate der
// Partner. Kea nimmt nur Verbindungen mit einem dieser Zertifikate an (require-client-certs) und nur die
// Befehle des Abgleichs (restrict-commands). Kea 2.4/2.6 kennt am eigenen Listener keine Basic-Auth –
// deshalb TLS mit Client-Zertifikat statt Passwort.
//
//   normalizeHa(raw, ctx)    features.dhcp.ha prüfen → { role, name, port, peers, pending } | { problem }
//   haKea(ha, env)           Teile der Kea-Konfiguration (Hooks, Multi-Threading, Steuer-Socket)
//   findHooksDir(exists)     Ordner mit libdhcp_ha.so und libdhcp_lease_cmds.so
//   ensureCert(dir, ip, …)   eigenes Zertifikat laden oder erzeugen (IP im Zertifikat, Client + Server)
//   writeBundle(dir, …)      Zertifikate der Partner als Vertrauensliste für Kea
//   status(socket)           Kea „status-get“ über den lokalen Steuer-Socket → HA-Zustand
//   heartbeat(peer, tls)     „ha-heartbeat“ an den Partner (HTTPS, eigenes Zertifikat) → erreichbar, Uhrzeit
//   partnersOf(ha)           wer beim Start antworten darf (Wächter), wem der Herzschlag gilt

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const https = require('node:https');
const crypto = require('node:crypto');
const { makeSelfSigned } = require('../cache/selfsigned');

const ROLES = ['primary', 'standby', 'backup'];
const PORT_DEFAULT = 8647;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_CERT = 4096;
const HOOK_DIRS = [
  '/usr/lib/kea/hooks', '/usr/lib64/kea/hooks', '/usr/lib/x86_64-linux-gnu/kea/hooks', '/usr/lib/aarch64-linux-gnu/kea/hooks',
  '/usr/lib/arm-linux-gnueabihf/kea/hooks', '/usr/local/lib/kea/hooks',
];
const HOOKS = ['libdhcp_lease_cmds.so', 'libdhcp_ha.so'];
// hot-standby wie im Entwurf: max-unacked-clients 0 = sofort übernehmen, sobald der Partner 30 s schweigt
const TIMING = Object.freeze(timing(process.env.GC_DHCP_HA_TEST_TIMING));
/** Nur für den Live-Test: „<Herzschlag ms>,<Stille ms>“ verkürzt die Zeiten (2000 … 60000 ms). */
function timing(raw) {
  const t = { heartbeatDelayMs: 10_000, maxResponseDelayMs: 30_000, maxAckDelayMs: 5_000, maxUnackedClients: 0, syncTimeoutMs: 60_000 };
  const m = /^(\d{4,5}),(\d{4,5})$/.exec(String(raw || ''));
  if (m && Number(m[1]) >= 1000 && Number(m[2]) >= 2000 && Number(m[2]) <= 60_000 && Number(m[1]) < Number(m[2])) {
    t.heartbeatDelayMs = Number(m[1]);
    t.maxResponseDelayMs = Number(m[2]);
  }
  return t;
}
const KNOWN_STATES = ['waiting', 'syncing', 'ready', 'hot-standby', 'partner-down', 'backup', 'terminated', 'in-maintenance',
  'partner-in-maintenance', 'communication-recovery', 'load-balancing', 'passive-backup', 'unavailable'];
const CERT_DAYS = 3650;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** PEM eines Zertifikats → { pem, sha256 } | null (nur ein Zertifikat, ≤ 4 KB, lesbar) */
function parseCert(pem) {
  if (typeof pem !== 'string' || pem.length > MAX_CERT) return null;
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----/g) || [];
  if (blocks.length !== 1) return null;
  try {
    const x = new crypto.X509Certificate(blocks[0]);
    return { pem: blocks[0].trim() + '\n', sha256: crypto.createHash('sha256').update(x.raw).digest('hex') };
  } catch (_e) { return null; }
}

/**
 * features.dhcp.ha (Server) prüfen. ctx = { self, hostIn(ip) }.
 *   { role, port, peers: [{ name, ip, role, cert }], pending }
 * → { role, name, port, peers: [{ name, ip, role, cert, sha256 }], pending, problem: null } | { problem: 'bad_ha' }
 * pending: noch nicht alle Zertifikate da (oder der Server wartet auf den primary) – dann läuft der primary
 * ohne HA weiter, standby und backup halten Kea aus.
 */
function normalizeHa(raw, { self, hostIn }) {
  const bad = { problem: 'bad_ha' };
  if (!isObj(raw) || !ROLES.includes(raw.role)) return bad;
  const port = Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535 ? raw.port : PORT_DEFAULT;
  const list = Array.isArray(raw.peers) ? raw.peers : [];
  if (list.length < 2 || list.length > 3) return bad;
  const peers = [];
  const names = new Set();
  const ips = new Set();
  for (const p of list) {
    if (!isObj(p) || !NAME_RE.test(p.name || '') || !ROLES.includes(p.role)) return bad;
    const ip = typeof p.ip === 'string' ? p.ip.trim() : '';
    if (!hostIn(ip) || names.has(p.name) || ips.has(ip)) return bad;
    names.add(p.name);
    ips.add(ip);
    const c = p.cert == null ? null : parseCert(p.cert);
    if (p.cert != null && !c) return bad;
    peers.push({ name: p.name, ip, role: p.role, cert: c ? c.pem : null, sha256: c ? c.sha256 : null });
  }
  const count = (r) => peers.filter((p) => p.role === r).length;
  if (count('primary') !== 1 || count('standby') !== 1 || count('backup') > 1) return bad;
  const me = peers.find((p) => p.role === raw.role);
  if (!me || me.ip !== self) return bad;
  return { role: raw.role, name: me.name, port, peers, pending: raw.pending === true || peers.some((p) => !p.cert), problem: null };
}

/** Wer darf antworten? start: beim Start von Kea erwartet (der aktive Partner); known: alle Partner. */
function partnersOf(ha) {
  if (!ha) return { start: [], known: [], heartbeat: [] };
  const others = ha.peers.filter((p) => p.name !== ha.name);
  const actives = others.filter((p) => p.role !== 'backup');
  // primary ↔ standby: der jeweils andere; backup: beide aktiven. Ein backup antwortet nie – sieht der
  // Wächter ihn, ist etwas falsch (z. B. ein alter Stand nach einem Rollentausch).
  return {
    start: actives.map((p) => p.ip),
    known: others.map((p) => p.ip),
    heartbeat: ha.role === 'backup' ? actives.filter((p) => p.role === 'primary').concat(actives.filter((p) => p.role === 'standby')) : actives,
  };
}

/** Kurzschlüssel der HA-Form: ändert er sich, startet Kea neu (Hooks lassen sich nicht sicher nachladen). */
function shapeKey(ha) {
  if (!ha || ha.pending) return 'plain';
  return crypto.createHash('sha256').update(JSON.stringify([ha.role, ha.name, ha.port, ha.peers.map((p) => [p.name, p.ip, p.role, p.sha256])])).digest('hex').slice(0, 16);
}

function findHooksDir(exists = (f) => fs.existsSync(f), dirs = HOOK_DIRS) {
  const env = process.env.GC_KEA_HOOKS_DIR;
  const list = env && env.startsWith('/') ? [env, ...dirs] : dirs;
  return list.find((d) => HOOKS.every((h) => exists(path.join(d, h)))) || null;
}

/**
 * Teile der Kea-Konfiguration für die HA. env = { hooksDir, certFile, keyFile, caFile, socketName }.
 * Kea 2.4 und 2.6: der Listener des HA-Hooks braucht Multi-Threading (klein: 2 Threads, 1 Listener).
 */
function haKea(ha, { hooksDir, certFile, keyFile, caFile, socketName }) {
  if (!ha || ha.pending) return null;
  for (const f of [hooksDir, certFile, keyFile, caFile, socketName]) if (typeof f !== 'string' || !f.startsWith('/')) throw new Error('bad ha file');
  return {
    'multi-threading': { 'enable-multi-threading': true, 'thread-pool-size': 2, 'packet-queue-size': 16 },
    'control-socket': { 'socket-type': 'unix', 'socket-name': socketName },
    'hooks-libraries': [
      { library: path.join(hooksDir, 'libdhcp_lease_cmds.so') },
      {
        library: path.join(hooksDir, 'libdhcp_ha.so'),
        parameters: {
          'high-availability': [{
            'this-server-name': ha.name,
            mode: 'hot-standby',
            'heartbeat-delay': TIMING.heartbeatDelayMs,
            'max-response-delay': TIMING.maxResponseDelayMs,
            'max-ack-delay': TIMING.maxAckDelayMs,
            'max-unacked-clients': TIMING.maxUnackedClients,
            'sync-timeout': TIMING.syncTimeoutMs,
            'wait-backup-ack': false,
            'trust-anchor': caFile,
            'cert-file': certFile,
            'key-file': keyFile,
            'require-client-certs': true,
            'restrict-commands': true,
            'multi-threading': { 'enable-multi-threading': true, 'http-dedicated-listener': true, 'http-listener-threads': 1, 'http-client-threads': 1 },
            peers: ha.peers.map((p) => ({ name: p.name, url: `https://${p.ip}:${ha.port}/`, role: p.role, 'auto-failover': p.role !== 'backup' })),
          }],
        },
      },
    ],
  };
}

function haFiles(dir) {
  const d = path.join(dir, 'ha');
  return { dir: d, certFile: path.join(d, 'cert.pem'), keyFile: path.join(d, 'key.pem'), caFile: path.join(d, 'peers.pem') };
}

/**
 * Eigenes Zertifikat für den Abgleich (0600 im Volume /gc-dhcp/ha). Neu erzeugt, wenn es fehlt, bald
 * abläuft, nicht zum Schlüssel passt, die LAN-Adresse nicht enthält oder kein Client-Zertifikat ist.
 * → { cert, sha256, created }
 */
function ensureCert(dir, ip, { name = 'gateway', now = Date.now } = {}) {
  const f = haFiles(dir);
  try {
    const cert = fs.readFileSync(f.certFile, 'utf8');
    const key = fs.readFileSync(f.keyFile, 'utf8');
    const x = new crypto.X509Certificate(cert);
    const sanOk = String(x.subjectAltName || '').split(',').map((s) => s.trim()).includes(`IP Address:${ip}`);
    const eku = Array.isArray(x.keyUsage) ? x.keyUsage : [];
    if (sanOk && eku.includes('1.3.6.1.5.5.7.3.2') && new Date(x.validTo).getTime() > now() + 30 * 86_400_000 && x.checkPrivateKey(crypto.createPrivateKey(key))) {
      return { cert, sha256: crypto.createHash('sha256').update(x.raw).digest('hex'), created: false };
    }
  } catch (_e) { /* fehlt oder unbrauchbar → neu */ }
  const c = makeSelfSigned({ commonName: `GateControl DHCP ${name}`.slice(0, 60), days: CERT_DAYS, altNames: [{ ip }], clientAuth: true });
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 });
  const write = (file, text) => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  write(f.keyFile, c.key);
  write(f.certFile, c.cert);
  return { cert: c.cert, sha256: c.sha256, created: true };
}

/** Vertrauensliste: die Zertifikate aller Partner (und das eigene). → sha256 des Inhalts | null */
function writeBundle(dir, peers, ownCert) {
  const f = haFiles(dir);
  const certs = [...new Set([ownCert, ...peers.map((p) => p.cert)].filter(Boolean).map((c) => c.trim() + '\n'))];
  if (!certs.length) return null;
  const text = certs.join('');
  try {
    fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 });
    const tmp = `${f.caFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, f.caFile);
  } catch (_e) { return null; }
  return crypto.createHash('sha256').update(text).digest('hex');
}

function cleanState(s) { return typeof s === 'string' && KNOWN_STATES.includes(s) ? s : (typeof s === 'string' && /^[a-z-]{1,32}$/.test(s) ? s : null); }

/** Antwort von „status-get“ → { mode, role, state, scopes, partner } | null */
function parseStatus(j) {
  const a = j && isObj(j.arguments) ? j.arguments : null;
  const h = a && Array.isArray(a['high-availability']) ? a['high-availability'][0] : null;
  const srv = h && isObj(h['ha-servers']) ? h['ha-servers'] : null;
  if (!srv || !isObj(srv.local)) return null;
  const l = srv.local;
  const r = isObj(srv.remote) ? srv.remote : null;
  const num = (v) => (Number.isFinite(v) ? v : null);
  return {
    mode: typeof h['ha-mode'] === 'string' ? h['ha-mode'] : null,
    role: ROLES.includes(l.role) ? l.role : null,
    state: cleanState(l.state),
    scopes: Array.isArray(l.scopes) ? l.scopes.length : 0,
    partner: r ? {
      role: ROLES.includes(r.role) ? r.role : null,
      state: cleanState(r['last-state']),
      inTouch: r['in-touch'] === true,
      interrupted: r['communication-interrupted'] === true,
      age: num(r.age),
      unackedLeft: num(r['unacked-clients-left']),
    } : null,
  };
}

/** Ein Befehl über den lokalen Steuer-Socket von Kea (nur in diesem Container erreichbar). */
function command(socketPath, cmd, { timeoutMs = 3000, connect = (p) => net.connect(p) } = {}) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); try { s.destroy(); } catch (_e) { /* zu */ } resolve(v); } };
    const s = connect(socketPath);
    const t = setTimeout(() => finish(tryParse(buf)), timeoutMs);
    s.on('connect', () => s.write(JSON.stringify({ command: cmd })));
    s.on('data', (d) => { buf += d; if (buf.length > 256 * 1024) finish(null); else { const v = tryParse(buf); if (v) finish(v); } });
    s.on('end', () => finish(tryParse(buf)));
    s.on('error', () => finish(null));
  });
}
function tryParse(s) { try { const v = JSON.parse(s); return Array.isArray(v) ? v[0] : v; } catch (_e) { return null; } }

async function status(socketPath, opts) {
  const j = await command(socketPath, 'status-get', opts);
  return j && j.result === 0 ? parseStatus(j) : null;
}

/**
 * „ha-heartbeat“ an einen Partner – über denselben geschützten Weg wie Kea (HTTPS, Client-Zertifikat,
 * nur dieser Befehl). Liefert, ob er erreichbar ist, seinen HA-Zustand und die Zeitabweichung (Sekunden,
 * positiv = Partner geht vor). tls = { ca, cert, key } (Inhalte, nicht Pfade).
 */
function heartbeat({ ip, port }, tls, { timeoutMs = 4000, now = Date.now, request = https.request } = {}) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ command: 'ha-heartbeat', service: ['dhcp4'] });
    const t0 = now();
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = request({ host: ip, port, method: 'POST', path: '/', ca: tls.ca, cert: tls.cert, key: tls.key, rejectUnauthorized: true, agent: false, timeout: timeoutMs,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { if (buf.length < 64 * 1024) buf += d; });
        res.on('end', () => {
          const t1 = now();
          const j = tryParse(buf);
          const a = j && isObj(j.arguments) ? j.arguments : null;
          if (!a || j.result !== 0) return finish({ reachable: true, ok: false, error: 'refused', state: null, skewS: null, rttMs: t1 - t0 });
          const d = Date.parse(a['date-time'] || '');
          const skewS = Number.isFinite(d) ? Math.round((d - (t0 + t1) / 2) / 100) / 10 : null;
          finish({ reachable: true, ok: true, error: null, state: cleanState(a.state), skewS, rttMs: t1 - t0 });
        });
      });
    } catch (_e) { finish({ reachable: false, ok: false, error: 'error', state: null, skewS: null, rttMs: null }); return; }
    req.on('timeout', () => { req.destroy(); finish({ reachable: false, ok: false, error: 'timeout', state: null, skewS: null, rttMs: null }); });
    req.on('error', (err) => {
      const c = String(err && err.code || '');
      // TLS abgelehnt = Partner da, Zertifikat passt nicht (wichtiger Hinweis: „Abgleich gestört“)
      const tlsErr = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|ERR_TLS|EPROTO/.test(c) || /alert|certificate/i.test(String(err && err.message));
      finish({ reachable: tlsErr, ok: false, error: tlsErr ? 'tls' : (c === 'ECONNREFUSED' ? 'refused_conn' : 'unreachable'), state: null, skewS: null, rttMs: null });
    });
    req.end(body);
  });
}

module.exports = {
  normalizeHa, parseCert, partnersOf, shapeKey, findHooksDir, haKea, haFiles, ensureCert, writeBundle, parseStatus, status, command, heartbeat,
  ROLES, PORT_DEFAULT, HOOKS, HOOK_DIRS, TIMING, KNOWN_STATES,
};
