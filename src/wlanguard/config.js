'use strict';

// `features.wlanguard` aus dem Config-Pull (WLAN-Wächter, Hausalarm – Vertrag im Server:
// docs/feature-wlan-guard.md, hier docs/wlanguard.md). Fehlt es, ist der Wächter aus.
// Alles hier ist Server-Eingabe und wird geprüft und begrenzt.

const { normalizeMac } = require('../features/macs');

const MAX_DEVICES = 16;
const MAX_BSSIDS = 16;
const TOLERANCES = new Set(['auto', 'normal', 'long']);
const SENSITIVITIES = new Set(['low', 'medium', 'high']);
const INTERVAL_DEFAULT_S = 15;
const IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function normalizeWlanGuard(raw) {
  const w = isObj(raw) ? raw : {};
  const watch = isObj(w.watch) ? w.watch : {};
  const seen = new Set();
  const devices = [];
  for (const d of Array.isArray(watch.devices) ? watch.devices : []) {
    const mac = normalizeMac(isObj(d) ? d.mac : null);
    if (!mac || seen.has(mac)) continue;
    seen.add(mac);
    devices.push({
      mac,
      tolerance: TOLERANCES.has(d.tolerance) ? d.tolerance : 'auto',
      learnUntil: Number.isSafeInteger(d.learnUntil) && d.learnUntil > 0 ? d.learnUntil : 0,
    });
    if (devices.length >= MAX_DEVICES) break;
  }
  const minDown = Number.isInteger(watch.minDown) ? Math.min(Math.max(1, watch.minDown), Math.max(1, devices.length)) : Math.min(2, Math.max(1, devices.length));
  const intervalSec = Number.isInteger(watch.intervalSec) ? Math.min(60, Math.max(10, watch.intervalSec)) : INTERVAL_DEFAULT_S;
  const sgMac = isObj(watch.sensorGateway) ? normalizeMac(watch.sensorGateway.mac) : null;
  return {
    enabled: w.enabled === true,
    devices,
    minDown,
    intervalSec,
    sensorGateway: sgMac && !seen.has(sgMac) ? { mac: sgMac } : null,
    // Stufe 2 (Funk-Sensor „wlanwache“): unabhängig vom Ausfall-Wächter – der Sensor kann am Pi laufen,
    // während der Wächter auf der NAS läuft
    sensor: normalizeSensor(w.sensor),
  };
}

function macList(v, max) {
  const out = [];
  for (const m of Array.isArray(v) ? v : []) {
    const mac = normalizeMac(m);
    if (mac && !out.includes(mac)) out.push(mac);
    if (out.length >= max) break;
  }
  return out;
}

/** Kanal: 'follow' (dem Access Point folgen, Standard) oder ein fester Kanal (2,4 GHz: 1–14, 5 GHz: 32–144 und 149–177). */
function normalizeChannel(v) {
  if (!Number.isInteger(v)) return 'follow';
  if ((v >= 1 && v <= 14) || (v >= 32 && v <= 144 && v % 4 === 0) || (v >= 149 && v <= 177 && (v - 149) % 4 === 0)) return v;
  return 'follow';
}

/**
 * Stufe 2: `features.wlanguard.sensor` (Funk-Sensor „wlanwache“, nur Pi mit USB-WLAN-Stick).
 *   enabled      an/aus (fehlt: aus)
 *   iface        'auto' oder der Name der Schnittstelle
 *   bssids       die eigenen Netze (≤ 16); leer = automatisch: die Netze, in denen die überwachten Geräte hängen
 *   channel      'follow' | fester Kanal
 *   sensitivity  'low' | 'medium' | 'high'
 *   stations     MACs der überwachten Geräte (für die Suche nach den eigenen Netzen, ≤ 16)
 *   scan         Kennung eines Suchlaufs (neu suchen, wenn sie sich ändert), 0 = keiner
 *   restart      Kennung „Sensor neu starten“ (Portal), 0 = keine
 */
function normalizeSensor(raw) {
  const s = isObj(raw) ? raw : {};
  return {
    enabled: s.enabled === true,
    iface: typeof s.iface === 'string' && IFACE_RE.test(s.iface) ? s.iface : 'auto',
    bssids: macList(s.bssids, MAX_BSSIDS),
    channel: normalizeChannel(s.channel),
    sensitivity: SENSITIVITIES.has(s.sensitivity) ? s.sensitivity : 'medium',
    stations: macList(s.stations, MAX_DEVICES),
    scan: Number.isSafeInteger(s.scan) && s.scan > 0 ? s.scan : 0,
    restart: Number.isSafeInteger(s.restart) && s.restart > 0 ? s.restart : 0,
  };
}

module.exports = { normalizeWlanGuard, normalizeSensor, normalizeChannel, MAX_DEVICES, MAX_BSSIDS, INTERVAL_DEFAULT_S, SENSITIVITIES };
