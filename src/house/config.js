'use strict';

// Haus-Failover (Schritt 5, docs/house-failover.md; Vertrag im Server docs/feature-house-failover.md):
// `features.house` aus dem Config-Pull prüfen. Fehlt es, ist das Haus-Failover aus und das Gateway ändert
// nichts am Netz. Alles hier ist Server-Eingabe und wird geprüft und begrenzt. Keine Seiteneffekte.
//
//   features.house = {
//     enabled: true,
//     mode: 'on' | 'drain',          drain = Rückfall läuft: die Geräte bekommen per DHCP schon den Heimrouter,
//                                    die Router-Adresse bleibt, bis alle ihre Lease verlängert haben
//     gen,                           Stand der Einstellungen
//     vip, prefix,                   schwebende Router-Adresse im Heimnetz (Präfix des Heimnetzes, 16 … 29)
//     vrid, priority,                VRRP: Kennung 1 … 255, Priorität 1 … 254 (höher = bevorzugt)
//     peers: [IPv4],                 LAN-Adressen der anderen Gateways mit der Router-Adresse (Unicast, ≤ 3)
//     auth,                          VRRP-Kennwort (8 Zeichen, vom Server je Heimnetz)
//     router,                        Heimrouter (normaler Weg der Geräte)
//     devices: [IPv4],               Adressen der ausgewählten Geräte (feste Adressen, ≤ 64)
//     limitMb, dayLimitMb,           Topf „Geräte“: Monat / Tag (0 = ohne Grenze) für Verkehr über LTE
//     rateKbit,                      Drosselung je Gerät und Richtung über LTE (0 = ohne)
//     b: { vip, vrid, priority,      Schritt 6 (Lastverteilung, optional): zweite schwebende Router-Adresse B mit eigener
//          devices: [IPv4] },        VRRP-Kennung und Priorität (gekreuzt: normal hält jedes Gateway eine Adresse);
//                                    devices = die Geräte, die per DHCP Adresse B bekommen (Teilmenge von devices)
//     preemptDelayS,                 0 = nopreempt (Schritt 5); 1 … 1000 = ein zurückkehrendes Gateway mit höherer
//                                    Priorität holt „seine“ Adresse nach so vielen Sekunden zurück (Lastverteilung)
//     block: 'day'|'month'|null,     der Server sieht den gemeinsamen Topf „Geräte“ aller Gateways voll → Geräte sperren
//   }

const { parseIpv4, ipToInt, maskOf } = require('../uplink/net');

const MAX_DEVICES = 64;
const MAX_PEERS = 3;
const LIMIT_DEFAULT_MB = 2048;
const DAY_LIMIT_DEFAULT_MB = 300;
const RATE_DEFAULT_KBIT = 2048;
const AUTH_RE = /^[A-Za-z0-9]{8}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function usableHost(ip) {
  const o = parseIpv4(ip);
  if (!o) return false;
  if (o[0] === 0 || o[0] === 127 || o[0] >= 224) return false;
  return !(o[0] === 169 && o[1] === 254);
}

/** Host-Adresse im Netz von `base`/`prefix` (weder Netz- noch Broadcast-Adresse) */
function hostInNet(ip, base, prefix) {
  if (!usableHost(ip)) return false;
  const m = maskOf(prefix);
  if (((ipToInt(ip) & m) >>> 0) !== ((ipToInt(base) & m) >>> 0)) return false;
  const host = (ipToInt(ip) & ~m) >>> 0;
  return host !== 0 && host !== ((~m) >>> 0);
}

function int(v, min, max, d) { return Number.isInteger(v) && v >= min && v <= max ? v : d; }

function off(problem) { return { enabled: false, mode: 'off', gen: 0, problem: problem || null }; }

/**
 * Zweite Router-Adresse (Lastverteilung) prüfen → { b, problemB }. Ein ungültiges B schaltet nie das Ganze ab:
 * Adresse A läuft weiter, B bleibt weg und `problemB` nennt den Grund.
 */
function normalizeB(raw, a) {
  if (raw === undefined || raw === null) return { b: null, problemB: null };
  if (!isObj(raw)) return { b: null, problemB: 'bad_b' };
  const vip = typeof raw.vip === 'string' ? raw.vip.trim() : '';
  if (!hostInNet(vip, a.vip, a.prefix) || vip === a.vip || vip === a.router || a.peers.includes(vip) || a.devices.includes(vip)) return { b: null, problemB: 'bad_vip_b' };
  const vrid = int(raw.vrid, 1, 255, null);
  if (vrid === null || vrid === a.vrid) return { b: null, problemB: 'bad_vrid_b' };
  const priority = int(raw.priority, 1, 254, null);
  if (priority === null) return { b: null, problemB: 'bad_priority_b' };
  const want = new Set((Array.isArray(raw.devices) ? raw.devices : []).filter((x) => typeof x === 'string').map((x) => x.trim()));
  return { b: { vip, vrid, priority, devices: a.devices.filter((d) => want.has(d)) }, problemB: null };
}

function normalizeHouse(raw) {
  if (!isObj(raw) || raw.enabled !== true) return off(null);
  const mode = raw.mode === 'drain' ? 'drain' : 'on';
  const prefix = int(raw.prefix, 16, 29, null);
  if (prefix === null) return off('bad_prefix');
  const vip = typeof raw.vip === 'string' ? raw.vip.trim() : '';
  const router = typeof raw.router === 'string' ? raw.router.trim() : '';
  if (!usableHost(vip) || !hostInNet(vip, vip, prefix)) return off('bad_vip');
  if (!hostInNet(router, vip, prefix) || router === vip) return off('bad_router');
  const vrid = int(raw.vrid, 1, 255, null);
  if (vrid === null) return off('bad_vrid');
  const priority = int(raw.priority, 1, 254, null);
  if (priority === null) return off('bad_priority');
  const auth = typeof raw.auth === 'string' && AUTH_RE.test(raw.auth) ? raw.auth : null;
  if (!auth) return off('bad_auth');
  const peers = [...new Set((Array.isArray(raw.peers) ? raw.peers : []).filter((x) => typeof x === 'string').map((x) => x.trim())
    .filter((x) => hostInNet(x, vip, prefix) && x !== vip && x !== router))].slice(0, MAX_PEERS);
  const devices = [...new Set((Array.isArray(raw.devices) ? raw.devices : []).filter((x) => typeof x === 'string').map((x) => x.trim())
    .filter((x) => hostInNet(x, vip, prefix) && x !== vip && x !== router && !peers.includes(x)))].slice(0, MAX_DEVICES);
  const base = { vip, prefix, router, vrid, peers, devices };
  const { b, problemB } = normalizeB(raw.b, base);
  return {
    enabled: true,
    mode,
    gen: Number.isSafeInteger(raw.gen) && raw.gen > 0 ? raw.gen : 0,
    vip,
    prefix,
    network: [24, 16, 8, 0].map((s) => ((ipToInt(vip) & maskOf(prefix)) >>> s) & 255).join('.'),
    vrid,
    priority,
    peers,
    auth,
    router,
    devices,
    limitMb: int(raw.limitMb, 0, 1_000_000, LIMIT_DEFAULT_MB),
    dayLimitMb: int(raw.dayLimitMb, 0, 1_000_000, DAY_LIMIT_DEFAULT_MB),
    rateKbit: int(raw.rateKbit, 0, 1_000_000, RATE_DEFAULT_KBIT),
    b,
    // Geräte, die Adresse A nutzen (ohne B: alle) – fürs Vergessen der Verbindungen, wenn A abgegeben wird
    devicesA: b ? devices.filter((d) => !b.devices.includes(d)) : devices.slice(),
    preemptDelayS: int(raw.preemptDelayS, 0, 1000, 0),
    block: raw.block === 'day' || raw.block === 'month' ? raw.block : null,
    problem: null,
    problemB,
  };
}

module.exports = { normalizeHouse, hostInNet, usableHost, MAX_DEVICES, MAX_PEERS, LIMIT_DEFAULT_MB, DAY_LIMIT_DEFAULT_MB, RATE_DEFAULT_KBIT };
