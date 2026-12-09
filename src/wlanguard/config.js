'use strict';

// `features.wlanguard` aus dem Config-Pull (WLAN-Wächter, Hausalarm – Vertrag im Server:
// docs/feature-wlan-guard.md, hier docs/wlanguard.md). Fehlt es, ist der Wächter aus.
// Alles hier ist Server-Eingabe und wird geprüft und begrenzt.

const { normalizeMac } = require('../features/macs');

const MAX_DEVICES = 16;
const TOLERANCES = new Set(['auto', 'normal', 'long']);
const INTERVAL_DEFAULT_S = 15;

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
  };
}

module.exports = { normalizeWlanGuard, MAX_DEVICES, INTERVAL_DEFAULT_S };
