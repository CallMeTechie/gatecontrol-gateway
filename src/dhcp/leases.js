'use strict';

// DHCP-Rolle: die Lease-Datei von Kea (memfile, CSV) lesen (docs/dhcp.md „Leases“). Kea hängt jede
// Änderung als Zeile an; die letzte Zeile je Adresse gilt. Beim Aufräumen (LFC) liegen Teile in
// <datei>.2 und <datei>.1 – Kea selbst liest beim Start .2, .1, dann die Datei. Genauso hier.
//
//   parseCsv(text)            → Map ip → Eintrag (letzte Zeile gewinnt)
//   readLeases(file, opts)    → [{ ip, mac, hostname, expires, cltt, state }] nur aktive, sortiert
//
// Spalten (Kea 2.x): address,hwaddr,client_id,valid_lifetime,expire,subnet_id,fqdn_fwd,fqdn_rev,
// hostname,state,user_context[,pool_id]. state 0 = vergeben, 1 = abgelehnt, 2 = abgelaufen-zurückgeholt.

const fs = require('node:fs');

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_LEASES = 1024;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

/** Kea maskiert Kommas im Hostnamen als &#x2c; */
function unescape(v) { return String(v || '').replace(/&#x2c;/gi, ','); }

function cleanHost(v) {
  // eslint-disable-next-line no-control-regex
  const s = unescape(v).replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\.$/, '').slice(0, 63);
  return s || null;
}

function parseCsv(text, into = new Map()) {
  const lines = String(text || '').split('\n');
  const head = (lines.shift() || '').trim().split(',');
  const col = (n) => head.indexOf(n);
  const ci = { address: col('address'), hwaddr: col('hwaddr'), valid: col('valid_lifetime'), expire: col('expire'), hostname: col('hostname'), state: col('state') };
  if (ci.address < 0 || ci.expire < 0) return into;
  for (const line of lines) {
    if (!line.trim()) continue;
    const c = line.split(',');
    const ip = c[ci.address];
    if (!IPV4.test(ip || '')) continue;
    const expire = Number(c[ci.expire]);
    const valid = ci.valid >= 0 ? Number(c[ci.valid]) : NaN;
    const mac = ci.hwaddr >= 0 ? String(c[ci.hwaddr] || '').toLowerCase() : '';
    into.set(ip, {
      ip,
      mac: MAC.test(mac) ? mac : null,
      hostname: ci.hostname >= 0 ? cleanHost(c[ci.hostname]) : null,
      expires: Number.isFinite(expire) ? expire * 1000 : null,
      cltt: Number.isFinite(expire) && Number.isFinite(valid) ? (expire - valid) * 1000 : null,
      state: ci.state >= 0 ? Number(c[ci.state]) || 0 : 0,
    });
  }
  return into;
}

function readSmall(file, read) {
  try {
    const t = read(file);
    return typeof t === 'string' && t.length <= MAX_BYTES ? t : null;
  } catch (_e) { return null; }
}

/** Aktive Leases (state 0, nicht abgelaufen), nach Adresse sortiert, höchstens 1024. */
function readLeases(file, { now = Date.now(), read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const map = new Map();
  for (const f of [`${file}.2`, `${file}.1`, `${file}.completed`, file]) {
    const t = readSmall(f, read);
    if (t) parseCsv(t, map);
  }
  const ipNum = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  return [...map.values()]
    .filter((l) => l.state === 0 && l.expires && l.expires > now && l.mac)
    .sort((a, b) => ipNum(a.ip) - ipNum(b.ip))
    .slice(0, MAX_LEASES);
}

module.exports = { parseCsv, readLeases, MAX_LEASES };
