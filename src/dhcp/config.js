'use strict';

// DHCP-Rolle (Schritt 3 „DHCP einfach“, docs/dhcp.md; Vertrag im Server docs/feature-home-dhcp.md):
// `features.dhcp` aus dem Config-Pull prüfen und daraus die Konfiguration für ISC Kea DHCPv4 bauen.
// Alles hier ist Server-Eingabe und wird geprüft und begrenzt. Keine Seiteneffekte.
//
//   features.dhcp = {
//     mode: 'prepare' | 'on',          fehlt / anderes: aus
//     gen,                             Stand der Einstellungen (zum Abgleich „angewendet“)
//     subnet: '<netz>/<präfix>',       Heimnetz dieses Gateways (muss zum LAN passen)
//     router,                          Router für die Geräte (Option 3) = Heimrouter
//     self,                            eigene LAN-Adresse beim Einrichten (muss gleich geblieben sein)
//     range: { start, end },           Adressbereich für neue Geräte
//     excludes: [{ start, end }],      Ausnahmen im Bereich (≤ 16)
//     leaseKnownS, leaseNewS,          Lease-Zeit bekannte (reservierte) / neue Geräte
//     dns: { mode: 'self'|'router'|'list', servers: [] }   Option 6 (self = DNS-Filter dieses Gateways)
//     reservations: [{ mac, ip, name }],   feste Adressen (≤ 512)
//     ha: { role, port, peers: [{ name, ip, role, cert }], pending }   Schritt 4 (ha.js): Ausfallschutz
//     house: { router, dns: [], devices: [{ mac, ip }] }   Schritt 5 (Haus-Failover, docs/house-failover.md): die
//                                      ausgewählten Geräte bekommen die schwebende Router-Adresse (Option 3) und
//                                      die DNS-Filter der Gateways (Option 6) – über ihre Reservierung
//            routerB, devices[].via   Schritt 6 (Lastverteilung): zweite Router-Adresse B; Geräte mit via: 'B'
//                                      bekommen sie als Option 3, alle anderen ausgewählten Adresse A
//   }
//
// buildKea(cfg, env) → Kea-JSON: raw sockets auf genau der LAN-Schnittstelle, memfile-Leases,
// ohne Multi-Threading, Lease-Zeit über die Klasse KNOWN (reserviert) bzw. Standard, Pools um
// Ausnahmen, eigene Adresse, Router und DNS herum. Haus-Failover: Optionen je Reservierung (die
// Reservierung schlägt Subnetz und Klassen; Geräte ohne Reservierung bekommen eine mit der Adresse vom Server).

const { parseIpv4, ipToInt, intToIp, maskOf } = require('../uplink/net');
const HA = require('./ha');

const MODES = ['prepare', 'on'];
const LEASE_MIN_S = 600;                 // 10 Min.
const LEASE_MAX_S = 30 * 24 * 3600;      // 30 Tage
const LEASE_KNOWN_DEFAULT_S = 3 * 24 * 3600;
const LEASE_NEW_DEFAULT_S = 12 * 3600;
const MAX_EXCLUDES = 16;
const MAX_RESERVATIONS = 512;
const MAX_POOLS = 32;
const MAX_HOUSE_DEVICES = 64;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isV4 = (v) => typeof v === 'string' && !!parseIpv4(v.trim());

/** Host-Adresse, die ein Gerät haben kann: kein 0/8, 127/8, Link-Local, Multicast/Reserviert. */
function usableHost(ip) {
  const o = parseIpv4(ip);
  if (!o) return false;
  if (o[0] === 0 || o[0] === 127 || o[0] >= 224) return false;
  return !(o[0] === 169 && o[1] === 254);
}

/** '192.0.2.0/24' → { network, prefix } (Präfix 16 … 29) | null */
function parseSubnet(s) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(typeof s === 'string' ? s.trim() : '');
  if (!m || !parseIpv4(m[1])) return null;
  const prefix = Number(m[2]);
  if (prefix < 16 || prefix > 29) return null;
  const network = intToIp((ipToInt(m[1]) & maskOf(prefix)) >>> 0);
  if (network !== m[1]) return null;
  return { network, prefix };
}

/** Adresse im Netz und weder Netz- noch Broadcast-Adresse */
function hostIn(ip, net) {
  if (!usableHost(ip)) return false;
  const n = ipToInt(ip);
  const mask = maskOf(net.prefix);
  if (((n & mask) >>> 0) !== ipToInt(net.network)) return false;
  const host = (n & ~mask) >>> 0;
  return host !== 0 && host !== ((~mask) >>> 0);
}

function normMac(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/-/g, ':') : '';
  if (!MAC_RE.test(s) || s === '00:00:00:00:00:00' || s === 'ff:ff:ff:ff:ff:ff') return null;
  // Multicast-Bit gesetzt: keine Gerätekarte
  if (parseInt(s.slice(0, 2), 16) & 1) return null;
  return s;
}

/** Name → Hostname für Kea (Kleinbuchstaben, Ziffern, Bindestrich, ≤ 63) oder null */
function hostnameOf(name) {
  if (typeof name !== 'string') return null;
  const s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 63).replace(/-$/, '');
  return s || null;
}

function lease(v, dflt) { return Number.isInteger(v) && v >= LEASE_MIN_S && v <= LEASE_MAX_S ? v : dflt; }

function off(problem) {
  return { mode: 'off', gen: 0, problem: problem || null };
}

/**
 * Bereich minus Ausnahmen → zusammenhängende Pools [[start, end], …] (als Zahlen), höchstens MAX_POOLS.
 * `holes`: einzelne Adressen bzw. [s, e]-Paare, die nie im Pool liegen dürfen.
 */
function splitPools(start, end, holes) {
  const cuts = holes.map((x) => (Array.isArray(x) ? x : [x, x])).filter(([s, e]) => e >= start && s <= end).sort((a, b) => a[0] - b[0]);
  const pools = [];
  let cur = start;
  for (const [s, e] of cuts) {
    if (s > cur) pools.push([cur, s - 1]);
    if (e + 1 > cur) cur = e + 1;
    if (cur > end) break;
  }
  if (cur <= end) pools.push([cur, end]);
  return pools.slice(0, MAX_POOLS);
}

function poolSize(pools) { return pools.reduce((a, [s, e]) => a + (e - s + 1), 0); }

/** features.dhcp (roh) → geprüfte Einstellungen bzw. { mode: 'off', problem } */
function normalizeDhcp(raw) {
  if (!isObj(raw) || !MODES.includes(raw.mode)) return off(null);
  const net = parseSubnet(raw.subnet);
  if (!net) return off('bad_subnet');
  const router = isV4(raw.router) ? raw.router.trim() : '';
  if (!hostIn(router, net)) return off('bad_router');
  const self = isV4(raw.self) ? raw.self.trim() : '';
  if (!hostIn(self, net) || self === router) return off('bad_self');
  const r = isObj(raw.range) ? raw.range : {};
  const rs = isV4(r.start) ? r.start.trim() : '';
  const re = isV4(r.end) ? r.end.trim() : '';
  if (!hostIn(rs, net) || !hostIn(re, net) || ipToInt(rs) > ipToInt(re)) return off('bad_range');
  const excludes = [];
  for (const x of Array.isArray(raw.excludes) ? raw.excludes.slice(0, MAX_EXCLUDES) : []) {
    if (!isObj(x) || !hostIn(String(x.start || '').trim(), net)) continue;
    const s = String(x.start).trim();
    const e = hostIn(String(x.end || '').trim(), net) ? String(x.end).trim() : s;
    if (ipToInt(s) > ipToInt(e)) continue;
    excludes.push({ start: s, end: e });
  }
  // DNS (Option 6): DNS-Filter dieses Gateways, der Heimrouter oder eine Liste (≤ 2, nie gemischt)
  const d = isObj(raw.dns) ? raw.dns : {};
  let dns;
  if (d.mode === 'self') dns = { mode: 'self', servers: [] };
  else if (d.mode === 'list') {
    const servers = (Array.isArray(d.servers) ? d.servers : []).filter(isV4).map((x) => x.trim()).filter(usableHost).slice(0, 2);
    if (!servers.length) return off('bad_dns');
    dns = { mode: 'list', servers: [...new Set(servers)] };
  } else dns = { mode: 'router', servers: [] };
  // Reservierungen: eine je MAC und je Adresse, im Netz, nicht die eigene, nicht der Router
  const reservations = [];
  const macs = new Set();
  const ips = new Set([self, router]);
  const names = new Set();
  let dropped = 0;
  const list = Array.isArray(raw.reservations) ? raw.reservations : [];
  for (const x of list) {
    if (reservations.length >= MAX_RESERVATIONS) { dropped++; continue; }
    const mac = isObj(x) ? normMac(x.mac) : null;
    const ip = isObj(x) && isV4(x.ip) ? x.ip.trim() : '';
    if (!mac || !hostIn(ip, net) || macs.has(mac) || ips.has(ip)) { dropped++; continue; }
    macs.add(mac);
    ips.add(ip);
    let hn = hostnameOf(x.name);
    if (hn) {
      const base = hn;
      for (let i = 2; names.has(hn); i++) hn = `${base.slice(0, 58)}-${i}`;
      names.add(hn);
    }
    reservations.push({ mac, ip, hostname: hn });
  }
  // Schritt 4: Ausfallschutz mit Partnern (ha.js). Ohne `ha`: ein Gateway wie in Schritt 3.
  let ha = null;
  if (raw.ha !== undefined && raw.ha !== null) {
    ha = HA.normalizeHa(raw.ha, { self, hostIn: (ip) => hostIn(ip, net) && ip !== router });
    if (ha.problem) return off(ha.problem);
    // keine Reservierung auf der Adresse eines Partners
    const peerIps = new Set(ha.peers.map((p) => p.ip));
    const before = reservations.length;
    for (let i = reservations.length - 1; i >= 0; i--) if (peerIps.has(reservations[i].ip)) reservations.splice(i, 1);
    dropped += before - reservations.length;
  }
  // Schritt 5: Haus-Failover – ausgewählte Geräte bekommen die schwebende Router-Adresse
  const house = normalizeHousePart(raw.house, net, { self, router, reservations, peers: ha ? ha.peers.map((p) => p.ip) : [] });
  // die Adressen ALLER Partner liegen nie im Pool – so sind die Pools auf allen Partnern gleich
  const holes = [ipToInt(self), ipToInt(router), ...excludes.map((x) => [ipToInt(x.start), ipToInt(x.end)])];
  if (house) holes.push(ipToInt(house.router));
  if (house && house.routerB) holes.push(ipToInt(house.routerB));
  if (ha) for (const p of ha.peers) holes.push(ipToInt(p.ip));
  for (const s of dns.servers) if (hostIn(s, net)) holes.push(ipToInt(s));
  const pools = splitPools(ipToInt(rs), ipToInt(re), holes);
  if (!pools.length) return off('bad_range');
  return {
    mode: raw.mode,
    gen: Number.isSafeInteger(raw.gen) && raw.gen > 0 ? raw.gen : 0,
    subnet: `${net.network}/${net.prefix}`,
    network: net.network,
    prefix: net.prefix,
    router,
    self,
    range: { start: rs, end: re },
    excludes,
    pools: pools.map(([s, e]) => [intToIp(s), intToIp(e)]),
    poolSize: poolSize(pools),
    leaseKnownS: lease(raw.leaseKnownS, LEASE_KNOWN_DEFAULT_S),
    leaseNewS: lease(raw.leaseNewS, LEASE_NEW_DEFAULT_S),
    dns,
    reservations,
    dropped,
    ha,
    house,
    problem: null,
  };
}

/**
 * features.dhcp.house → { router, routerB, dns, devices: [{ mac, ip, via }] } | null. Ungültiges wird verworfen, nie das Ganze:
 * ohne gültige Router-Adresse kein Haus-Teil (alle Geräte bekommen den Heimrouter wie bisher). Ein Gerät mit
 * Reservierung behält deren Adresse; eines ohne bekommt eine Reservierung mit der Adresse vom Server, wenn sie frei ist.
 */
function normalizeHousePart(raw, net, { self, router, reservations, peers }) {
  if (!isObj(raw)) return null;
  const vip = isV4(raw.router) ? raw.router.trim() : '';
  if (!hostIn(vip, net) || vip === self || vip === router || peers.includes(vip) || reservations.some((r) => r.ip === vip)) return null;
  const dns = [...new Set((Array.isArray(raw.dns) ? raw.dns : []).filter(isV4).map((x) => x.trim()).filter(usableHost))].slice(0, 2);
  // Lastverteilung: Adresse B wie A geprüft; ungültig → ohne B (alle ausgewählten Geräte bekommen A)
  const vb = isV4(raw.routerB) ? raw.routerB.trim() : '';
  const routerB = vb && hostIn(vb, net) && vb !== vip && vb !== self && vb !== router && !peers.includes(vb) && !reservations.some((r) => r.ip === vb) ? vb : null;
  const byMac = new Map(reservations.map((r) => [r.mac, r]));
  const used = new Set([self, router, vip, ...(routerB ? [routerB] : []), ...peers, ...reservations.map((r) => r.ip)]);
  const devices = [];
  const seen = new Set();
  for (const x of Array.isArray(raw.devices) ? raw.devices.slice(0, MAX_HOUSE_DEVICES) : []) {
    const mac = isObj(x) ? normMac(x.mac) : null;
    if (!mac || seen.has(mac)) continue;
    const r = byMac.get(mac);
    const via = routerB && x.via === 'B' ? 'B' : 'A';
    if (r) { seen.add(mac); devices.push({ mac, ip: r.ip, reserved: true, via }); continue; }
    const ip = isObj(x) && isV4(x.ip) ? x.ip.trim() : '';
    if (!hostIn(ip, net) || used.has(ip)) continue;
    seen.add(mac);
    used.add(ip);
    devices.push({ mac, ip, reserved: false, via });
  }
  return { router: vip, routerB, dns, devices };
}

/**
 * Passen die Einstellungen zum Netz, wie dieses Gateway es gerade sieht? → Problem oder null.
 *   lan = { iface, lanIp, cidr }   homeRouter = Default-Gateway
 */
function checkLan(cfg, lan, homeRouter) {
  if (!lan || !IFACE_RE.test(lan.iface || '') || !lan.lanIp || !lan.cidr) return 'no_lan';
  if (cfg.subnet !== lan.cidr || cfg.self !== lan.lanIp) return 'net_changed';
  if (homeRouter && cfg.router !== homeRouter) return 'router_changed';
  return null;
}

/** DNS-Server für Option 6: self → eigene LAN-Adresse (DNS-Filter), router → Heimrouter, list → wie angegeben. */
function dnsServers(cfg) {
  if (cfg.dns.mode === 'self') return [cfg.self];
  if (cfg.dns.mode === 'list') return cfg.dns.servers.slice();
  return [cfg.router];
}

/**
 * Kea-DHCPv4-Konfiguration. env = { iface, leaseFile, ha? }.
 * ha (Schritt 4) = { hooksDir, certFile, keyFile, caFile, socketName }: mit `cfg.ha` (nicht pending) kommen der
 * HA-Hook, Multi-Threading und der lokale Steuer-Socket dazu – sonst genau die Konfiguration aus Schritt 3.
 * Lease-Zeit: reservierte Geräte (Klasse KNOWN) leaseKnownS, alle anderen leaseNewS. T1/T2 rechnet Kea
 * (50 % / 87,5 %). match-client-id aus: Geräte werden an der MAC erkannt – wie die Reservierungen.
 */
function buildKea(cfg, { iface, leaseFile, ha = null }) {
  if (!IFACE_RE.test(iface || '')) throw new Error('bad iface');
  if (typeof leaseFile !== 'string' || !leaseFile.startsWith('/')) throw new Error('bad lease file');
  // Haus-Failover: die Reservierung der ausgewählten Geräte trägt Option 3 (Router-Adresse) und Option 6 (DNS-Filter)
  // Lastverteilung (Schritt 6): je Gerät Adresse A oder B als Option 3 – laut fester Verteilung vom Server
  const house = cfg.house || null;
  const optsFor = (via) => [{ name: 'routers', data: via === 'B' && house.routerB ? house.routerB : house.router }, ...(house.dns.length ? [{ name: 'domain-name-servers', data: house.dns.join(', ') }] : [])];
  const houseBy = new Map(house ? house.devices.map((d) => [d.mac, d]) : []);
  const reservations = cfg.reservations.map((r) => ({ 'hw-address': r.mac, 'ip-address': r.ip, ...(r.hostname ? { hostname: r.hostname } : {}), ...(houseBy.has(r.mac) ? { 'option-data': optsFor(houseBy.get(r.mac).via) } : {}) }));
  if (house) for (const d of house.devices) if (!d.reserved) reservations.push({ 'hw-address': d.mac, 'ip-address': d.ip, 'option-data': optsFor(d.via) });
  const haPart = cfg.ha && ha ? HA.haKea(cfg.ha, ha) : null;
  return {
    Dhcp4: {
      'interfaces-config': { interfaces: [`${iface}/${cfg.self}`], 'dhcp-socket-type': 'raw', 're-detect': false },
      'lease-database': { type: 'memfile', persist: true, name: leaseFile, 'lfc-interval': 3600 },
      'multi-threading': haPart ? haPart['multi-threading'] : { 'enable-multi-threading': false },
      ...(haPart ? { 'control-socket': haPart['control-socket'], 'hooks-libraries': haPart['hooks-libraries'] } : {}),
      'host-reservation-identifiers': ['hw-address'],
      'match-client-id': false,
      authoritative: false,
      'valid-lifetime': cfg.leaseNewS,
      'calculate-tee-times': true,
      'client-classes': [{ name: 'gc_known', test: "member('KNOWN')", 'valid-lifetime': cfg.leaseKnownS }],
      'sanity-checks': { 'lease-checks': 'fix-del' },
      'expired-leases-processing': { 'reclaim-timer-wait-time': 60, 'hold-reclaimed-time': 3600 },
      subnet4: [{
        id: 1,
        subnet: cfg.subnet,
        pools: cfg.pools.map(([s, e]) => ({ pool: `${s} - ${e}` })),
        'option-data': [
          { name: 'routers', data: cfg.router },
          { name: 'domain-name-servers', data: dnsServers(cfg).join(', ') },
        ],
        reservations,
      }],
      // output_options (mit Unterstrich) verstehen Kea 2.4 (Debian/Ubuntu, nativ) und 2.6 (Image)
      loggers: [{ name: 'kea-dhcp4', output_options: [{ output: 'stdout' }], severity: 'INFO' }],
    },
  };
}

module.exports = {
  normalizeDhcp, normalizeHousePart, checkLan, buildKea, dnsServers, splitPools, poolSize, parseSubnet, hostIn, normMac, hostnameOf,
  LEASE_KNOWN_DEFAULT_S, LEASE_NEW_DEFAULT_S, MAX_RESERVATIONS, MAX_EXCLUDES,
};
