'use strict';

// Config-Hash wie der Server ihn bildet – Kern, weil beide Profile (home und
// container) dieselbe Konfiguration abholen. Bisher in src/features/config.js.

const crypto = require('node:crypto');

/**
 * JSON mit rekursiv sortierten Objektschlüsseln, Arrays in Lieferreihenfolge,
 * ohne Leerzeichen; `undefined` fällt weg (wie JSON.stringify).
 */
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : stableJson(x))).join(',') + ']';
  const parts = [];
  for (const k of Object.keys(v).sort()) {
    if (v[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + stableJson(v[k]));
  }
  return '{' + parts.join(',') + '}';
}

/**
 * Config-Hash wie der Server ihn bildet (Vertrag, Änderung Server-Seite 1):
 * ohne `features` der Bibliotheks-Hash, sonst
 * 'sha256:' + sha256hex(libHash + '\n' + stableJson(features)).
 * UDP-Routen (`udp_routes`, docs/udp.md) kennt das Schema der Bibliothek
 * nicht; ist das Feld da, kommt es danach dazu:
 * 'sha256:' + sha256hex(h + '\nudp_routes\n' + stableJson(udp_routes)).
 */
function configHash(cfgBody, libComputeHash) {
  const { features, udp_routes: udpRoutes, ...rest } = cfgBody || {};
  let h = libComputeHash(rest);
  if (features !== undefined) {
    h = 'sha256:' + crypto.createHash('sha256').update(h + '\n' + stableJson(features), 'utf8').digest('hex');
  }
  if (udpRoutes !== undefined) {
    h = 'sha256:' + crypto.createHash('sha256').update(h + '\nudp_routes\n' + stableJson(udpRoutes), 'utf8').digest('hex');
  }
  return h;
}

module.exports = { stableJson, configHash };
