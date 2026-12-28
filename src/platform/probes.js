'use strict';

// Selbsttest „Was dieses Gateway kann“ – die Proben der späteren Heimnetz-Schritte
// (docs/platform-check.md). Jede Probe läuft in runGuarded (guard.js): Änderungen nur über
// ctx.change() mit vorher feststehendem Rückbau; alles mit Adressen aus den
// Dokumentationsbereichen (RFC 5737), die nie in Gebrauch sind.
//
//   routing      ip_forward (nur lesen), Policy-Routing mit eigener Prüftabelle, MASQUERADE in einer
//                Prüfkette der vorhandenen nat-Tabelle, die von keiner Kette angesprungen wird (iptables),
//                sonst in einer eigenen nft-Prüftabelle; legt nie eine nat- oder filter-Tabelle an
//   vip          keepalived da, NET_RAW (VRRP und gratuitous ARP), zusätzliche Adresse (scope host,
//                sofort wieder gelöscht), Multicast-Gruppe 224.0.0.18 beitreten und verlassen
//   dhcp         Port 67 frei (Tabelle lesen, dann kurz binden), Broadcast, NET_RAW, Kea vorhanden?
//                Läuft schon der eigene Kea (DHCP-Rolle), ist Port 67 von uns belegt: ok, Hinweis own_kea
//   address      feste Adresse im Heimnetz? (nur lesen, address.js) – Voraussetzung der DHCP-Rolle
//   dhcpServers  vorsichtiger Hinweis: ein DHCPINFORM (vergibt keine Adresse) und 3 s auf Antworten warten
//   dhcpHa       Ausfallschutz (Schritt 4): HA-Hook da und ladbar (kea-dhcp4 -t mit einer Wegwerf-Konfiguration),
//                Port des Abgleichs (8647/TCP) auf der LAN-Adresse frei, Partner erreichbar (Herzschlag des
//                Dienstes dhcp), Uhrzeit synchron (Abweichung zum Partner bzw. zu einer Zeitquelle ≤ 10 s)
//
// Ergebnis je Probe: { ok: true | false | null, reason, hints: [...], … } – nie eine Adresse.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { buildInform, parseReply } = require('./dhcpWire');
const HA = require('../dhcp/ha');
const { makeSelfSigned } = require('../cache/selfsigned');
const { addressMode } = require('./address');

function envInt(name, dflt, min, max) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
}

const PROBE_TABLE = envInt('GC_PROBE_TABLE', 7399, 1, 2 ** 31 - 1);
const PROBE_PRIO = envInt('GC_PROBE_RULE_PRIO', 7399, 1, 32000);
const PROBE_SRC = '192.0.2.253/32';      // RFC 5737, nie in Gebrauch
const PROBE_DST = '198.51.100.253/32';   // RFC 5737, nie in Gebrauch
const PROBE_ADDR = '192.0.2.252/32';     // Prüfadresse der VIP-Probe (scope host)
const NAT_CHAIN = 'GC_PROBE_NAT';
const NFT_TABLE = 'gc_probe';
const VRRP_GROUP = '224.0.0.18';
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
const INFORM_WAIT_MS = envInt('GC_PROBE_INFORM_WAIT_MS', 3000, 500, 10_000);

const ruleArgs = (verb) => ['-4', 'rule', verb, 'from', PROBE_SRC, 'lookup', String(PROBE_TABLE), 'priority', String(PROBE_PRIO)];
const routeArgs = (verb) => ['-4', 'route', verb, 'unreachable', PROBE_DST, 'table', String(PROBE_TABLE)];
const addrArgs = (verb, iface) => ['-4', 'addr', verb, PROBE_ADDR, 'dev', iface, ...(verb === 'add' ? ['scope', 'host'] : [])];

const short = (s) => (String(s || '').trim().split('\n')[0] || '').slice(0, 120) || null;

function classifyIp(stderr) {
  const s = String(stderr || '');
  if (/ENOENT/.test(s)) return 'no_ip_tool';
  if (/Operation not permitted|EPERM|Permission denied/i.test(s)) return 'no_permission';
  return 'no_policy_routing';
}

function classifyIpt(stderr) {
  const s = String(stderr || '');
  if (/ENOENT/.test(s)) return 'no_iptables';
  if (/Permission denied|Operation not permitted|you must be root/i.test(s)) return 'no_permission';
  if (/Table does not exist|can't initialize iptables table/i.test(s)) return 'no_nat';
  if (/Couldn't load target|No chain\/target\/match|Unknown arg|unknown option/i.test(s)) return 'no_masquerade';
  return 'no_nat';
}

/** "198.51.100.0/24" → "198.51.100.255" */
function broadcastOf(cidr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(cidr || ''));
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  const p = Number(m[5]);
  if (o.some((x) => x > 255) || p < 1 || p > 30) return null;
  const n = o.reduce((a, x) => ((a << 8) + x) >>> 0, 0);
  const host = (0xffffffff >>> p) >>> 0;
  const b = (n | host) >>> 0;
  return [24, 16, 8, 0].map((s) => (b >>> s) & 255).join('.');
}

function bindUdp(sock, port, address) {
  return new Promise((resolve) => {
    const onErr = (err) => { sock.removeListener('listening', onOk); resolve({ ok: false, code: err && err.code }); };
    const onOk = () => { sock.removeListener('error', onErr); resolve({ ok: true, code: null }); };
    sock.once('error', onErr);
    sock.once('listening', onOk);
    try { sock.bind({ port, address, exclusive: true }); } catch (err) { sock.removeListener('error', onErr); sock.removeListener('listening', onOk); resolve({ ok: false, code: err && err.code }); }
  });
}

function closeSock(sock) {
  return new Promise((resolve) => {
    try { sock.close(() => resolve()); } catch (_e) { resolve(); }
  });
}

// ─── routing ─────────────────────────────────────────────────────────────

/**
 * Gibt es die nat-Tabelle schon? Nur dann prüft die Probe darin – sie anzulegen wäre eine
 * bleibende Änderung (legacy: iptable_nat bleibt bis zum Neustart geladen; nft-Backend: die
 * Tabelle `ip nat` bliebe stehen). Nur lesen: /proc/net/ip_tables_names bzw. `nft list table`.
 */
async function natTablePresent(ctx, sys, backend) {
  if (backend === 'legacy') return /^nat$/m.test(sys.readText('/proc/net/ip_tables_names') || '');
  const t = await ctx.exec('nft', ['list', 'table', 'ip', 'nat']);
  return !!t.ok;
}

async function natIptables(ctx, sys) {
  const v = await ctx.exec('iptables', ['-V']);
  if (!v.ok) return { ok: false, reason: 'no_iptables', backend: null };
  const backend = /nf_tables/i.test(v.stdout || '') ? 'nft' : 'legacy';
  if (!(await natTablePresent(ctx, sys, backend))) return { ok: false, reason: 'nat_not_loaded', backend: null, iptBackend: backend };
  const n = await ctx.change('iptables', ['-w', '-t', 'nat', '-N', NAT_CHAIN], 'iptables', ['-w', '-t', 'nat', '-X', NAT_CHAIN]);
  if (!n.ok && !/already exists/i.test(n.stderr || '')) return { ok: false, reason: classifyIpt(n.stderr), backend: null, iptBackend: backend, detail: short(n.stderr) };
  const m = await ctx.change('iptables', ['-w', '-t', 'nat', '-A', NAT_CHAIN, '-s', PROBE_SRC, '-d', PROBE_DST, '-j', 'MASQUERADE'], 'iptables', ['-w', '-t', 'nat', '-F', NAT_CHAIN]);
  if (!m.ok) return { ok: false, reason: classifyIpt(m.stderr), backend: null, iptBackend: backend, detail: short(m.stderr) };
  return { ok: true, reason: null, backend, iptBackend: backend };
}

/** Eigene Prüftabelle in nft: ihr Löschen nimmt Kette, Regel und die Verbindungsverfolgung wieder mit. */
async function natNft(ctx) {
  const v = await ctx.exec('nft', ['--version']);
  if (!v.ok) return { ok: false };
  const t = await ctx.change('nft', ['add', 'table', 'ip', NFT_TABLE], 'nft', ['delete', 'table', 'ip', NFT_TABLE]);
  if (!t.ok) return { ok: false };
  const c = await ctx.change('nft', ['add', 'chain', 'ip', NFT_TABLE, 'probe'], null, null);
  if (!c.ok) return { ok: false };
  const r = await ctx.change('nft', ['add', 'rule', 'ip', NFT_TABLE, 'probe', 'ip', 'saddr', PROBE_SRC.split('/')[0], 'ip', 'daddr', PROBE_DST.split('/')[0], 'masquerade'], null, null);
  return { ok: !!r.ok };
}

/** Policy DROP in FORWARD (z. B. von Docker)? Nur lesen – nie eine Tabelle anlegen. */
async function forwardPolicyDrop(ctx, sys, iptBackend) {
  if (iptBackend === 'legacy' && /^filter$/m.test(sys.readText('/proc/net/ip_tables_names') || '')) {
    const l = await ctx.exec('iptables', ['-w', '-n', '-L', 'FORWARD']);
    if (l.ok && /^Chain FORWARD \(policy DROP/m.test(l.stdout || '')) return true;
  }
  const n = await ctx.exec('nft', ['list', 'chain', 'ip', 'filter', 'FORWARD']);
  return !!(n.ok && /policy drop/i.test(n.stdout || ''));
}

async function routing(ctx, { sys, iptables = null }) {
  const hints = [];
  const out = (o) => ({ backend: null, forward, policy: false, hints, ...o });
  // 1. ip_forward – nur lesen; ob er sich setzen ließe, ohne ihn zu setzen
  const fv = (sys.readText('/proc/sys/net/ipv4/ip_forward') || '').trim();
  let forward = null;
  if (fv === '1') forward = 'on';
  else if (fv === '0') forward = sys.writable('/proc/sys/net/ipv4/ip_forward') ? 'off_settable' : 'off_host';
  // 2. Policy-Routing mit eigener Tabelle: Prüfregel und Prüfroute
  const rule = await ctx.change('ip', ruleArgs('add'), 'ip', ruleArgs('del'));
  if (!rule.ok) return out({ ok: false, reason: classifyIp(rule.stderr), detail: short(rule.stderr) });
  const route = await ctx.change('ip', routeArgs('add'), 'ip', routeArgs('del'));
  if (!route.ok && !/File exists/i.test(route.stderr || '')) return out({ ok: false, reason: classifyIp(route.stderr), detail: short(route.stderr) });
  // 3. NAT: MASQUERADE mit dem iptables des Gateways (nur in einer schon vorhandenen nat-Tabelle),
  //    sonst in einer eigenen nft-Prüftabelle
  //    Kann der Kernel keines der beiden iptables des Images, hilft auch eine nft-Prüftabelle nicht: Haus-Failover,
  //    Freigaben und das Limit der Notleitung brauchen iptables (iptables.js).
  if (iptables && iptables.managed && iptables.ok === false) {
    return out({ ok: false, reason: iptables.table === 'nat' ? 'no_nat' : 'no_iptables', policy: true, detail: short(iptables.error) });
  }
  const nat = await natIptables(ctx, sys);
  let backend = nat.ok ? nat.backend : null;
  if (!backend && (await natNft(ctx)).ok) backend = 'nft';
  if (backend && nat.reason === 'nat_not_loaded') hints.push('nat_not_loaded');
  // 4. Weiterleiten durch die Firewall des Hosts (nur lesen)
  if (await forwardPolicyDrop(ctx, sys, nat.iptBackend || nat.backend)) hints.push('forward_policy_drop');
  if (!backend && nat.reason === 'nat_not_loaded') return out({ ok: null, reason: 'nat_not_loaded', policy: true });
  if (!backend) return out({ ok: false, reason: nat.reason || 'no_nat', policy: true, detail: nat.detail || null });
  if (forward === 'off_host') return out({ ok: false, reason: 'forward_off', backend, policy: true });
  if (forward === 'off_settable') hints.push('forward_off_settable');
  if (forward === null) hints.push('forward_unknown');
  return { ok: true, reason: null, backend, forward, policy: true, hints };
}

// ─── vip ─────────────────────────────────────────────────────────────────

async function joinVrrpGroup(ctx, sys, lanIp) {
  const s = sys.udpSocket();
  ctx.onCleanup(() => closeSock(s));
  s.on('error', () => {});
  const b = await bindUdp(s, 0, lanIp);
  if (!b.ok) return false;
  ctx.check();
  try {
    s.addMembership(VRRP_GROUP, lanIp);
    s.dropMembership(VRRP_GROUP, lanIp);
    return true;
  } catch (_e) { return false; }
}

async function vip(ctx, { sys, lan }) {
  const hints = [];
  const out = (o) => ({ keepalived: null, multicast: null, hints, ...o });
  if (!lan || !IFACE_RE.test(lan.iface || '')) return out({ ok: false, reason: 'no_lan' });
  const caps = sys.caps();
  const ka = await ctx.exec('keepalived', ['--version']);
  const keepalived = ka.ok || !/ENOENT|not found/i.test(ka.stderr || '');
  if (!keepalived) return out({ ok: false, reason: 'no_keepalived', keepalived: false });
  if (caps && !caps.netRaw) return out({ ok: false, reason: 'no_net_raw', keepalived: true });
  // zusätzliche Adresse: scope host (wird nie als Absender gewählt), /32 (keine Route), sofort wieder weg
  const add = await ctx.change('ip', addrArgs('add', lan.iface), 'ip', addrArgs('del', lan.iface));
  if (!add.ok && !/File exists/i.test(add.stderr || '')) {
    const r = classifyIp(add.stderr);
    return out({ ok: false, reason: r === 'no_policy_routing' ? 'no_address' : r, keepalived: true, detail: short(add.stderr) });
  }
  const shown = await ctx.exec('ip', ['-4', '-o', 'addr', 'show', 'dev', lan.iface]);
  if (!shown.ok || !String(shown.stdout || '').includes(PROBE_ADDR)) return out({ ok: false, reason: 'no_address', keepalived: true });
  // Multicast (VRRP-Gruppe beitreten und verlassen); ohne: keepalived im Unicast-Modus wie bei Scan-Egress
  const link = await ctx.exec('ip', ['-o', 'link', 'show', 'dev', lan.iface]);
  const flags = sys.linkFlags(link.stdout);
  const multicast = flags.includes('MULTICAST') && lan.lanIp ? await joinVrrpGroup(ctx, sys, lan.lanIp) : false;
  if (!multicast) hints.push('unicast_only');
  const kind = sys.hostKind();
  if (kind === 'lxc') hints.push('filter_lxc');
  else if (kind === 'vm') hints.push('filter_vm');
  return { ok: true, reason: null, keepalived: true, multicast, hints };
}

// ─── dhcp ────────────────────────────────────────────────────────────────

async function dhcp(ctx, { sys, lan, ownDhcp = () => false }) {
  const hints = [];
  const out = (o) => ({ port67: null, kea: false, hints, ...o });
  if (!lan || !IFACE_RE.test(lan.iface || '')) return out({ ok: false, reason: 'no_lan' });
  const k = await ctx.exec('kea-dhcp4', ['-V']);
  const kea = !!k.ok;
  if (!kea) hints.push('kea_later');
  // die DHCP-Rolle läuft schon: Port 67 hält unser eigener Kea (Dienst dhcp) – nicht binden
  let own = false;
  try { own = ownDhcp() === true; } catch (_e) { own = false; }
  if (own) return { ok: true, reason: null, port67: 'own', kea: true, hints: ['own_kea'] };
  // 1. Port 67 belegt? Zuerst nur die Tabelle des Kernels lesen
  if (sys.udpPortBound(67)) return out({ ok: false, reason: 'port_busy', port67: 'busy', kea });
  // 2. kurz binden (nimmt nichts weg: Broadcasts gehen an alle, ein fremder Dienst hätte den Port schon)
  const s = sys.udpSocket();
  ctx.onCleanup(() => closeSock(s));
  s.on('error', () => {});
  s.on('message', () => {}); // Anfragen von Geräten werden nicht beantwortet
  const b = await bindUdp(s, 67, '0.0.0.0');
  if (!b.ok) {
    if (b.code === 'EADDRINUSE') return out({ ok: false, reason: 'port_busy', port67: 'busy', kea });
    return out({ ok: false, reason: b.code === 'EACCES' || b.code === 'EPERM' ? 'no_bind_permission' : 'port_error', port67: null, kea, detail: b.code || null });
  }
  let broadcast = true;
  try { s.setBroadcast(true); } catch (_e) { broadcast = false; }
  await closeSock(s);
  ctx.check();
  const link = await ctx.exec('ip', ['-o', 'link', 'show', 'dev', lan.iface]);
  if (link.ok && !sys.linkFlags(link.stdout).includes('BROADCAST')) broadcast = false;
  if (!broadcast) return out({ ok: false, reason: 'no_broadcast', port67: 'free', kea });
  const caps = sys.caps();
  if (caps && !caps.netRaw) return out({ ok: false, reason: 'no_net_raw', port67: 'free', kea });
  return { ok: true, reason: null, port67: 'free', kea, hints };
}

// ─── feste Adresse ───────────────────────────────────────────────────────

async function address(ctx, { sys, lan, runtime = null, addressRecheckMs = undefined }) {
  return addressMode({ exec: (b, a) => ctx.exec(b, a), sys, lan, runtime, sleep: (ms) => ctx.sleep(ms), recheckMs: addressRecheckMs });
}

// ─── Fremder DHCP-Server (Hinweis) ───────────────────────────────────────

async function dhcpServers(ctx, { sys, lan, homeRouter, oui, rand = Math.random, waitMs = INFORM_WAIT_MS }) {
  const out = (o) => ({ method: 'inform', servers: [], hints: [], ...o });
  if (!lan || !IFACE_RE.test(lan.iface || '') || !lan.lanIp || !lan.cidr) return out({ ok: null, reason: 'no_lan' });
  const mac = sys.macOf(lan.iface);
  const bcast = broadcastOf(lan.cidr);
  if (!mac || !bcast) return out({ ok: null, reason: 'no_lan' });
  // Der Port des DHCP-Clients: hält ihn ein Programm des Hosts, bleibt er unberührt
  if (sys.udpPortBound(68)) return out({ ok: null, reason: 'client_port_busy' });
  const s = sys.udpSocket();
  ctx.onCleanup(() => closeSock(s));
  s.on('error', () => {});
  const replies = [];
  s.on('message', (msg, rinfo) => {
    const r = parseReply(msg);
    if (r && replies.length < 32) replies.push({ ...r, from: rinfo && rinfo.address });
  });
  const b = await bindUdp(s, 68, '0.0.0.0');
  if (!b.ok) {
    if (b.code === 'EADDRINUSE') return out({ ok: null, reason: 'client_port_busy' });
    return out({ ok: null, reason: b.code === 'EACCES' || b.code === 'EPERM' ? 'no_bind_permission' : 'error', detail: b.code || null });
  }
  try { s.setBroadcast(true); } catch (_e) { return out({ ok: null, reason: 'no_broadcast' }); }
  ctx.check();
  const xid = Math.floor(rand() * 0xffffffff) >>> 0;
  const pkt = buildInform({ xid, ciaddr: lan.lanIp, mac });
  const sent = await new Promise((resolve) => {
    try { s.send(pkt, 67, bcast, (err) => resolve(!err)); } catch (_e) { resolve(false); }
  });
  if (!sent) return out({ ok: null, reason: 'send_failed' });
  await ctx.sleep(waitMs);
  const seen = new Map();
  for (const r of replies) {
    const id = r.serverId || r.from;
    if (!id || id === lan.lanIp || seen.has(id)) continue;
    let vendor = null;
    try { vendor = oui ? oui(sys.arpMac(id)) : null; } catch (_e) { vendor = null; }
    seen.set(id, { router: !!homeRouter && id === homeRouter, vendor: typeof vendor === 'string' ? vendor.slice(0, 60) : null });
  }
  const servers = [...seen.values()].sort((a, b) => Number(b.router) - Number(a.router)).slice(0, 4);
  const hints = [];
  if (!servers.length) hints.push('no_answer');
  if (servers.length > 1) hints.push('several');
  if (servers.length && !servers.some((x) => x.router)) hints.push('not_router');
  return { ok: true, reason: null, method: 'inform', servers, count: seen.size, hints };
}

// ─── Ausfallschutz (DHCP-HA) ─────────────────────────────────────────────

const CLOCK_MAX_S = 10;
const HA_PROBE_PEER = '192.0.2.254';   // RFC 5737: nur für die Wegwerf-Konfiguration, wird nie angesprochen

/** TCP-Port kurz auf der LAN-Adresse belegen und sofort wieder freigeben → 'free' | 'busy' | 'error' */
function tcpPortFree(ip, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve(err && err.code === 'EADDRINUSE' ? 'busy' : 'error'));
    srv.listen({ host: ip, port, exclusive: true }, () => srv.close(() => resolve('free')));
  });
}

/** Kea-Meldungskennungen aus einer Ausgabe – nie Adressen. */
function keaIdsOf(text) {
  const ids = String(text || '').match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{3,60}\b/g) || [];
  return [...new Set(ids)].filter((x) => !/^(INFO|WARN|DEBUG)_/.test(x)).slice(-4).join(' ').slice(0, 120) || null;
}

async function dhcpHa(ctx, { lan, haInfo = () => null, hooksDir = () => HA.findHooksDir(), clockProbe = null, tcpBind = tcpPortFree, tmpRoot = os.tmpdir(), now = Date.now }) {
  const hints = [];
  const out = (o) => ({ hook: false, port: null, partner: 'none', clock: 'unknown', clockSkewS: null, hints, ...o });
  if (!lan || !IFACE_RE.test(lan.iface || '') || !lan.lanIp) return out({ ok: false, reason: 'no_lan' });
  let info = null;
  try { info = haInfo() || null; } catch (_e) { info = null; }
  const port = info && Number.isInteger(info.port) ? info.port : HA.PORT_DEFAULT;
  // der Dienst dhcp (eigener Container) muss den Ausfallschutz auch können – nach einem Update wird er nicht
  // neu erstellt; fehlt er ganz, sagt das schon die DHCP-Rolle
  const service = info && typeof info.service === 'string' ? info.service : null;
  if (service === 'update') return out({ ok: false, reason: 'service_update' });
  if (service === 'no_hook') return out({ ok: false, reason: 'no_hook', hints: ['service'] });
  if (service === 'missing') hints.push('service_missing');
  // 1. Hook vorhanden und ladbar
  const dir = hooksDir();
  if (!dir) return out({ ok: false, reason: 'no_hook' });
  const v = await ctx.exec('kea-dhcp4', ['-V']);
  if (!v.ok) return out({ ok: false, reason: 'no_kea' });
  const active = !!(info && info.active);
  if (!active) {
    // Wegwerf-Konfiguration mit dem HA-Hook: kea-dhcp4 -t lädt die Bibliotheken und prüft die Parameter
    const t = fs.mkdtempSync(path.join(tmpRoot, 'gc-ha-probe-'));
    ctx.onCleanup(() => fs.rmSync(t, { recursive: true, force: true }));
    const c = makeSelfSigned({ commonName: 'GateControl probe', days: 2, altNames: [{ ip: lan.lanIp }], clientAuth: true });
    const files = { certFile: path.join(t, 'c.pem'), keyFile: path.join(t, 'k.pem'), caFile: path.join(t, 'ca.pem') };
    fs.writeFileSync(files.certFile, c.cert, { mode: 0o600 });
    fs.writeFileSync(files.keyFile, c.key, { mode: 0o600 });
    fs.writeFileSync(files.caFile, c.cert, { mode: 0o600 });
    const ha = { role: 'primary', name: 'probe-a', port, pending: false, peers: [{ name: 'probe-a', ip: lan.lanIp, role: 'primary' }, { name: 'probe-b', ip: HA_PROBE_PEER, role: 'standby' }] };
    const part = HA.haKea(ha, { hooksDir: dir, ...files, socketName: path.join(t, 's') });
    delete part['control-socket'];
    const cfg = { Dhcp4: { 'interfaces-config': { interfaces: [`${lan.iface}/${lan.lanIp}`], 'dhcp-socket-type': 'raw' }, 'lease-database': { type: 'memfile', persist: false }, ...part, subnet4: [] } };
    const file = path.join(t, 'kea.json');
    fs.writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
    const r = await ctx.exec('kea-dhcp4', ['-t', file]);
    ctx.check();
    if (!r.ok) return out({ ok: false, reason: 'hook_broken', detail: keaIdsOf(`${r.stdout}\n${r.stderr}`) });
  }
  // 2. Port des Abgleichs auf der LAN-Adresse
  let portState = 'own';
  if (!active) {
    portState = await tcpBind(lan.lanIp, port);
    if (portState === 'busy') return out({ ok: false, reason: 'port_busy', hook: true, port: 'busy' });
    if (portState === 'error') { portState = null; hints.push('port_untested'); }
  }
  // 3. Partner (nur mit Rolle im Ausfallschutz) und 4. Uhrzeit
  const beat = info && info.beat && typeof info.beat === 'object' ? info.beat : null;
  let partner = 'none';
  if (info && info.configured && active) {
    if (!beat) partner = 'unknown';
    else if (beat.ok) partner = 'ok';
    else partner = beat.error === 'tls' ? 'tls' : 'unreachable';
  }
  let skew = beat && beat.ok && Number.isFinite(beat.skewS) ? beat.skewS : null;
  let clockSource = skew !== null ? 'partner' : null;
  if (skew === null && clockProbe) {
    try {
      const t0 = now();
      const r = await clockProbe();
      if (r && Number.isFinite(r.date)) { skew = Math.round((r.date - (t0 + now()) / 2) / 100) / 10; clockSource = 'internet'; }
      else if (r && r.clockError) { skew = null; clockSource = 'cert_error'; }
    } catch (_e) { skew = null; }
  }
  let clock = 'unknown';
  if (clockSource === 'cert_error') clock = 'skew';
  else if (skew !== null) clock = Math.abs(skew) <= CLOCK_MAX_S ? 'ok' : 'skew';
  if (clock === 'unknown') hints.push('clock_unknown');
  if (info && info.configured && !active) hints.push(info.pending ? 'ha_pending' : 'ha_starting');
  const base = { hook: true, port: portState, partner, clock, clockSkewS: skew, clockSource, hints };
  if (clock === 'skew') return { ok: false, reason: 'clock_skew', ...base };
  if (partner === 'tls') return { ok: false, reason: 'partner_tls', ...base };
  if (partner === 'unreachable') return { ok: false, reason: 'partner_unreachable', ...base };
  return { ok: true, reason: null, ...base };
}

/**
 * Aufräumen ohne vorherigen Lauf (Neustart nach einem Absturz mitten in einer Probe). Die
 * Prüfkette in der nat-Tabelle nur, wenn es die Tabelle gibt – sonst würde schon das Aufräumen
 * sie anlegen.
 */
async function leftovers(exec, sys, iface) {
  const list = [
    ['ip', ruleArgs('del')],
    ['ip', routeArgs('del')],
    ['nft', ['delete', 'table', 'ip', NFT_TABLE]],
  ];
  if (IFACE_RE.test(iface || '')) list.push(['ip', addrArgs('del', iface)]);
  const v = await exec('iptables', ['-V']);
  if (v && v.ok && (await natTablePresent({ exec }, sys, /nf_tables/i.test(v.stdout || '') ? 'nft' : 'legacy'))) {
    list.push(['iptables', ['-w', '-t', 'nat', '-F', NAT_CHAIN]], ['iptables', ['-w', '-t', 'nat', '-X', NAT_CHAIN]]);
  }
  for (const [bin, args] of list) await exec(bin, args);
  return list.length;
}

module.exports = {
  routing, vip, dhcp, dhcpServers, address, dhcpHa, tcpPortFree, leftovers, broadcastOf, classifyIp, classifyIpt, bindUdp,
  PROBE_TABLE, PROBE_PRIO, PROBE_SRC, PROBE_DST, PROBE_ADDR, NAT_CHAIN, NFT_TABLE, VRRP_GROUP,
};
