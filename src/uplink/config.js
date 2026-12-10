'use strict';

// `features.uplink` aus dem Config-Pull (Notleitung – Ersatz-Internet über einen LTE-/5G-Router,
// Vertrag im Server: docs/feature-uplink-failover.md, hier docs/uplink-failover.md). Fehlt es, ist
// die Notleitung aus und das Gateway ändert nichts am Netz. Alles hier ist Server-Eingabe und wird
// geprüft und begrenzt.
//
//   enabled          an/aus (fehlt: aus)
//   router           Adresse des Ersatzrouters (vom Admin eingetragen)
//   address          eigene zweite Adresse dieses Gateways im Netz des Ersatzrouters (vom Server vergeben)
//   prefix           Präfixlänge dieses Netzes (16 … 30)
//   testIntervalMin  regelmäßiger Testlauf der Ersatzleitung (5 … 1440 Min., Standard 30)
//   limitMb          Datenlimit im Monat für den Verkehr über die Ersatzleitung (0 = ohne Limit, Standard 500)
//   test             Kennung „Jetzt testen“ (neue Kennung = sofort testen, 0 = keine)

const { parseIpv4, ipToInt, intToIp, sameNet } = require('./net');

const TEST_INTERVAL_DEFAULT_MIN = 30;
const LIMIT_DEFAULT_MB = 500;
const MAX_LIMIT_MB = 1_000_000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Eine einzelne Host-Adresse, die als Router/eigene Adresse taugt (kein 0/8, 127/8, Link-Local, Multicast). */
function usableHost(ip) {
  const o = parseIpv4(ip);
  if (!o) return false;
  if (o[0] === 0 || o[0] === 127 || o[0] >= 224) return false;
  if (o[0] === 169 && o[1] === 254) return false;
  return true;
}

/** Netz- oder Broadcast-Adresse ihres Netzes? */
function edgeOfNet(ip, prefix) {
  const n = ipToInt(ip);
  const mask = prefix === 0 ? 0 : (~(0xffffffff >>> prefix)) >>> 0;
  const host = (n & ~mask) >>> 0;
  return host === 0 || host === ((~mask) >>> 0);
}

function off(reason) {
  return { enabled: false, router: null, address: null, prefix: 24, testIntervalMin: TEST_INTERVAL_DEFAULT_MIN, limitMb: LIMIT_DEFAULT_MB, test: 0, problem: reason || null };
}

function normalizeUplink(raw) {
  if (!isObj(raw) || raw.enabled !== true) return off(null);
  const prefix = Number.isInteger(raw.prefix) && raw.prefix >= 16 && raw.prefix <= 30 ? raw.prefix : 24;
  const router = typeof raw.router === 'string' ? raw.router.trim() : '';
  const address = typeof raw.address === 'string' ? raw.address.trim() : '';
  if (!usableHost(router) || !usableHost(address)) return off('bad_address');
  if (router === address || !sameNet(router, address, prefix) || edgeOfNet(router, prefix) || edgeOfNet(address, prefix)) return off('bad_address');
  const interval = Number.isInteger(raw.testIntervalMin) ? Math.min(1440, Math.max(5, raw.testIntervalMin)) : TEST_INTERVAL_DEFAULT_MIN;
  const limit = Number.isInteger(raw.limitMb) && raw.limitMb >= 0 ? Math.min(MAX_LIMIT_MB, raw.limitMb) : LIMIT_DEFAULT_MB;
  return {
    enabled: true,
    router,
    address,
    prefix,
    network: intToIp((ipToInt(router) & ((~(0xffffffff >>> prefix)) >>> 0)) >>> 0),
    testIntervalMin: interval,
    limitMb: limit,
    test: Number.isSafeInteger(raw.test) && raw.test > 0 ? raw.test : 0,
    problem: null,
  };
}

module.exports = { normalizeUplink, usableHost, TEST_INTERVAL_DEFAULT_MIN, LIMIT_DEFAULT_MB };
