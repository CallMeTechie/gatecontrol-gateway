'use strict';

// Notleitung: gemerkte Server-Adressen und der Schalter „Notbetrieb“ für den ganzen Prozess.
//
// DNS: Fällt das Festnetz aus, antwortet oft auch der Namensdienst (meist der Heimrouter) nicht
// mehr. Die Adressen des Servers und des WireGuard-Endpunkts werden deshalb vorher aufgelöst
// und gemerkt; dns.lookup() liefert sie für genau diese Namen, solange der Notbetrieb läuft –
// und sonst nur, wenn die echte Auflösung scheitert. Alle anderen Namen gehen unverändert durch.
// Nur IPv4: die Regeln der Notleitung gelten für IPv4.
//
// metered(): true im Notbetrieb – große, verschiebbare Übertragungen (Speedtest,
// Zwischenspeicher, Druckaufträge) pausieren, Alarme und Heartbeat nicht.

const dns = require('node:dns');
const { parseIpv4 } = require('./net');

const pins = new Map(); // Name (klein) → [IPv4]
let active = false;
let installed = false;
let origLookup = null;

function setPins(map) {
  pins.clear();
  for (const [host, ips] of Object.entries(map || {})) {
    const list = (Array.isArray(ips) ? ips : []).filter((x) => parseIpv4(x));
    if (list.length) pins.set(String(host).toLowerCase(), list.slice(0, 8));
  }
}
function setActive(on) { active = !!on; }
function metered() { return active; }
function pinned(host) { return pins.get(String(host || '').toLowerCase()) || null; }

function answer(ips, opts, cb) {
  if (opts && opts.all) return process.nextTick(cb, null, ips.map((address) => ({ address, family: 4 })));
  return process.nextTick(cb, null, ips[0], 4);
}

/** dns.lookup einmal umhängen (idempotent). */
function install() {
  if (installed) return;
  installed = true;
  origLookup = dns.lookup;
  dns.lookup = function pinnedLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (typeof opts === 'number') opts = { family: opts };
    const ips = pinned(hostname);
    const fam = opts && opts.family;
    if (!ips || typeof cb !== 'function' || fam === 6 || fam === 'IPv6') return origLookup.call(dns, hostname, options, callback);
    if (active) return answer(ips, opts, cb);
    return origLookup.call(dns, hostname, opts, (err, ...rest) => {
      if (err && /ENOTFOUND|EAI_AGAIN|ETIMEOUT|ESERVFAIL|ECONNREFUSED/.test(String(err.code || err.message))) return answer(ips, opts, cb);
      return cb(err, ...rest);
    });
  };
}

/** Nur für Tests: Ursprungszustand. */
function _reset() {
  if (installed && origLookup) dns.lookup = origLookup;
  installed = false;
  origLookup = null;
  pins.clear();
  active = false;
}

module.exports = { install, setPins, setActive, metered, pinned, _reset };
