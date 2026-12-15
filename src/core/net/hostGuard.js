'use strict';

// Host-Guard für Docker-DNS-Ziele (docs/feature-con10er-integration.md, 5.2).
//
// Vor jeder Verbindung zu einem Ziel (HTTP, TCP, UDP, Probe) löst das
// Container-Gateway den Namen selbst auf und verbindet sich mit genau der
// geprüften Adresse (kein zweites Auflösen, kein DNS-Rebinding). Erlaubt ist
// nur eine Adresse in einem Subnetz einer angehängten Schnittstelle. Immer
// gesperrt: Loopback, Link-Local, Metadaten-Adressen, die eigenen Adressen,
// das Gateway jedes Netzes (Docker-Host, erste Adresse bzw. Standard-Gateway)
// und gesperrte Netze (con10er-gc). Sonst: `target_outside_attached_networks`.

const net = require('node:net');
const dns = require('node:dns');
const fs = require('node:fs');

const REASON = 'target_outside_attached_networks';

// Immer gesperrt, egal in welchem Netz
const ALWAYS_BLOCKED = new net.BlockList();
ALWAYS_BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS_BLOCKED.addSubnet('127.0.0.0', 8, 'ipv4'); // Loopback
ALWAYS_BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4'); // Link-Local, darin 169.254.169.254 (Metadaten)
ALWAYS_BLOCKED.addSubnet('224.0.0.0', 3, 'ipv4'); // Multicast, reserviert, Broadcast
ALWAYS_BLOCKED.addAddress('100.100.100.200', 'ipv4'); // Metadaten (Alibaba)
ALWAYS_BLOCKED.addAddress('::', 'ipv6');
ALWAYS_BLOCKED.addAddress('::1', 'ipv6');
ALWAYS_BLOCKED.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_BLOCKED.addSubnet('ff00::', 8, 'ipv6');
ALWAYS_BLOCKED.addAddress('fd00:ec2::254', 'ipv6'); // Metadaten (AWS, IPv6)

const famName = (ip) => (net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/** Erste Adresse eines IPv4-Subnetzes (Docker vergibt dort das Gateway = den Host). */
function firstHost(address, prefix) {
  if (!net.isIPv4(address) || prefix >= 31) return null;
  const n = address.split('.').reduce((acc, o) => (acc * 256) + Number(o), 0);
  const size = 2 ** (32 - prefix);
  const first = Math.floor(n / size) * size + 1;
  return [24, 16, 8, 0].map((s) => Math.floor(first / (2 ** s)) % 256).join('.');
}

/** Standard-Gateway aus /proc/net/route (IPv4), sonst null. */
function readDefaultGateway(path = '/proc/net/route') {
  try {
    for (const line of fs.readFileSync(path, 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length > 2 && f[1] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(f[2])) {
        const b = Buffer.from(f[2], 'hex');
        return [b[3], b[2], b[1], b[0]].join('.');
      }
    }
  } catch (_e) { /* kein procfs */ }
  return null;
}

function defaultLookup(host) {
  return new Promise((resolve, reject) => {
    dns.lookup(host, { all: true, verbatim: true }, (err, list) => (err ? reject(err) : resolve(list || [])));
  });
}

/**
 * @param {{ attached: { list: () => Promise<object[]> },
 *   blockedNetworks?: () => string[], lookup?: (host: string) => Promise<Array<{address: string}>>,
 *   defaultGateway?: () => string|null }} opts
 */
/**
 * Freigegebene Ziele (§10.5, GC_ALLOW_TARGETS): `host:port`-Paare, die auch
 * außerhalb der angehängten Netze erlaubt sind – nur genau dieser Port, nie
 * Loopback, Link-Local oder Metadaten (ALWAYS_BLOCKED gilt weiter).
 */
function normalizeAllowTargets(list) {
  return (list || []).map((t) => ({ host: String(t.host).toLowerCase(), port: Number(t.port) }));
}

function createHostGuard({ attached, blockedNetworks = () => [], lookup = defaultLookup, defaultGateway = readDefaultGateway, allowTargets = [] }) {
  const allowList = normalizeAllowTargets(allowTargets);
  const isAllowTarget = (host, port) => port !== undefined && allowList.some((t) => t.host === host.toLowerCase() && t.port === Number(port));
  async function rules() {
    const list = await attached.list();
    const blockedNames = new Set(blockedNetworks());
    const allow = new net.BlockList();
    const deny = new net.BlockList();
    for (const e of list) {
      const fam = e.family === 6 ? 'ipv6' : 'ipv4';
      deny.addAddress(e.address, fam); // das Gateway selbst
      if (e.network && blockedNames.has(e.network)) { deny.addSubnet(e.address, e.prefix, fam); continue; }
      allow.addSubnet(e.address, e.prefix, fam);
      const gw = firstHost(e.address, e.prefix);
      if (gw) deny.addAddress(gw, 'ipv4'); // Docker-Host in diesem Netz
    }
    const dgw = defaultGateway();
    if (dgw && net.isIPv4(dgw)) deny.addAddress(dgw, 'ipv4');
    return { allow, deny };
  }

  function allowedBy(r, raw) {
    // IPv4-gemappte IPv6-Adresse wie IPv4 behandeln
    const ip = /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(raw) ? raw.slice(7) : raw;
    const fam = famName(ip);
    if (ALWAYS_BLOCKED.check(ip, fam)) return false;
    if (r.deny.check(ip, fam)) return false;
    return r.allow.check(ip, fam);
  }

  /**
   * → { ok: true, address } | { ok: false, reason, address? }. `family` (4|6)
   * schränkt die Auswahl ein (UDP-Sockets haben eine feste Familie).
   */
  async function check(host, { family, port } = {}) {
    const h = String(host || '').trim().replace(/^\[|\]$/g, '');
    if (!h) return { ok: false, reason: REASON };
    let candidates;
    if (net.isIP(h)) candidates = [h];
    else {
      try { candidates = (await lookup(h)).map((a) => a.address); } catch (_e) { return { ok: false, reason: 'target_unresolvable' }; }
    }
    if (family) candidates = candidates.filter((a) => net.isIP(a) === family);
    if (isAllowTarget(h, port)) {
      // freigegebenes Ziel: auch Docker-Host/Bridge-Gateway, aber nie ALWAYS_BLOCKED
      const allowed = candidates.find((a) => {
        const ip = /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(a) ? a.slice(7) : a;
        return !ALWAYS_BLOCKED.check(ip, famName(ip));
      });
      if (allowed) return { ok: true, address: allowed, allowTarget: true };
      return { ok: false, reason: REASON, address: candidates[0] || null };
    }
    const r = await rules();
    const address = candidates.find((a) => allowedBy(r, a));
    if (address) return { ok: true, address };
    return { ok: false, reason: REASON, address: candidates[0] || null };
  }

  return { check, REASON };
}

module.exports = { createHostGuard, firstHost, readDefaultGateway, normalizeAllowTargets, REASON };
