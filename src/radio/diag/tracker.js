'use strict';

// Verlauf je Zigbee-Gerät für die Diagnose (docs/radio.md „Zigbee-Diagnose“):
//   * erreichbar ja/nein und „Aussetzer“ (Wechsel erreichbar → nicht erreichbar),
//     aus der Abfrage alle 60 s und in Echtzeit aus dem WebSocket von deCONZ,
//   * Verlauf 7 Tage stündlich (je Stunde: war das Gerät mindestens einmal nicht erreichbar?),
//   * zuletzt gesehen und der übliche Meldeabstand (Median der letzten Abstände),
//   * Batterie.
// Klein und in /state gesichert (radio-diag.json), damit ein Neustart des Gateways
// den Verlauf nicht löscht.

const HOUR_MS = 3600_000;
const KEEP_HOURS = 168;
const KEEP_MS = 7 * 24 * HOUR_MS;
const MAX_MARKS = 200;          // Aussetzer/Rückkehr je Gerät in 7 Tagen
const MAX_GAPS = 20;
const MIN_GAP_S = 30;           // kürzere Abstände sind Folgemeldungen, kein Meldeabstand
const MAX_DEVICES = 256;
const MAC_RE = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/;

const hourOf = (ms) => Math.floor(ms / HOUR_MS);
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

class DeviceTracker {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.devices = new Map();   // mac → Eintrag
  }

  _dev(mac) {
    if (typeof mac !== 'string' || !MAC_RE.test(mac)) return null;
    let d = this.devices.get(mac);
    if (!d) {
      if (this.devices.size >= MAX_DEVICES) return null;
      d = { reachable: null, lastSeen: null, battery: null, hours: new Map(), downs: [], ups: [], gaps: [] };
      this.devices.set(mac, d);
    }
    return d;
  }

  /**
   * Erreichbarkeit melden (Abfrage oder WebSocket). → 'down' (neuer Aussetzer), 'up' (wieder da) oder null.
   * Die erste Meldung nach dem Start zählt nicht als Aussetzer.
   */
  reach(mac, reachable, at = this.now()) {
    const d = this._dev(mac);
    if (!d || typeof reachable !== 'boolean') return null;
    const before = d.reachable;
    d.reachable = reachable;
    this._mark(d, reachable, at);
    if (before === true && reachable === false) { d.downs.push(at); this._prune(d); return 'down'; }
    if (before === false && reachable === true) { d.ups.push(at); this._prune(d); return 'up'; }
    return null;
  }

  /** Stunde des Verlaufs: [Anzahl nicht erreichbar, Anzahl Meldungen]. */
  _mark(d, reachable, at) {
    const h = hourOf(at);
    const cur = d.hours.get(h) || [0, 0];
    cur[1]++;
    if (!reachable) cur[0]++;
    d.hours.set(h, cur);
  }

  /** Zuletzt gesehen (ms) – merkt sich den Abstand zur vorigen Meldung. */
  seen(mac, ms) {
    const d = this._dev(mac);
    if (!d || !Number.isFinite(ms) || ms > this.now() + 5 * 60_000) return;
    if (d.lastSeen !== null && ms > d.lastSeen) {
      const gap = Math.round((ms - d.lastSeen) / 1000);
      if (gap >= MIN_GAP_S) {
        d.gaps.push(gap);
        if (d.gaps.length > MAX_GAPS) d.gaps.splice(0, d.gaps.length - MAX_GAPS);
      }
    }
    if (d.lastSeen === null || ms > d.lastSeen) d.lastSeen = ms;
  }

  battery(mac, pct) {
    const d = this._dev(mac);
    if (d && Number.isInteger(pct) && pct >= 0 && pct <= 100) d.battery = pct;
  }

  _prune(d) {
    const cut = this.now() - KEEP_MS;
    d.downs = d.downs.filter((x) => x >= cut).slice(-MAX_MARKS);
    d.ups = d.ups.filter((x) => x >= cut).slice(-MAX_MARKS);
    const minHour = hourOf(this.now()) - KEEP_HOURS;
    for (const h of d.hours.keys()) if (h <= minHour) d.hours.delete(h);
  }

  /** Geräte, die deCONZ nicht mehr kennt, vergessen. */
  keepOnly(macs) {
    const keep = new Set(macs);
    for (const mac of [...this.devices.keys()]) if (!keep.has(mac)) this.devices.delete(mac);
  }

  /** Aussetzer in den letzten `ms` Millisekunden. */
  flaps(mac, ms = 24 * HOUR_MS) {
    const d = this.devices.get(mac);
    if (!d) return 0;
    const cut = this.now() - ms;
    return d.downs.filter((x) => x >= cut).length;
  }

  downs(mac) { const d = this.devices.get(mac); return d ? d.downs.slice() : []; }
  ups(mac) { const d = this.devices.get(mac); return d ? d.ups.slice() : []; }
  lastSeen(mac) { const d = this.devices.get(mac); return d ? d.lastSeen : null; }
  reachable(mac) { const d = this.devices.get(mac); return d ? d.reachable : null; }
  batteryOf(mac) { const d = this.devices.get(mac); return d ? d.battery : null; }

  /** Üblicher Meldeabstand in Sekunden (Median, ab 3 Abständen) oder null. */
  interval(mac) {
    const d = this.devices.get(mac);
    return d && d.gaps.length >= 3 ? median(d.gaps) : null;
  }

  /** 168 Zeichen, älteste Stunde zuerst: '1' erreichbar, '0' in der Stunde nicht erreichbar, '-' keine Daten. */
  history(mac) {
    const d = this.devices.get(mac);
    const end = hourOf(this.now());
    let out = '';
    for (let h = end - KEEP_HOURS + 1; h <= end; h++) {
      const v = d ? d.hours.get(h) : null;
      out += !v || !v[1] ? '-' : (v[0] > 0 ? '0' : '1');
    }
    return out;
  }

  toJSON() {
    const out = {};
    for (const [mac, d] of this.devices) {
      this._prune(d);
      out[mac] = { r: d.reachable, s: d.lastSeen, b: d.battery, h: [...d.hours].map(([h, v]) => [h, v[0], v[1]]), d: d.downs, u: d.ups, g: d.gaps };
    }
    return out;
  }

  load(j) {
    if (!j || typeof j !== 'object') return;
    const nums = (a, n) => (Array.isArray(a) ? a.filter((x) => Number.isFinite(x)).slice(-n) : []);
    for (const [mac, x] of Object.entries(j).slice(0, MAX_DEVICES)) {
      const d = this._dev(mac);
      if (!d || !x || typeof x !== 'object') continue;
      d.reachable = typeof x.r === 'boolean' ? x.r : null;
      d.lastSeen = Number.isFinite(x.s) ? x.s : null;
      d.battery = Number.isInteger(x.b) ? x.b : null;
      for (const e of Array.isArray(x.h) ? x.h.slice(-KEEP_HOURS - 2) : []) {
        if (Array.isArray(e) && e.every((v) => Number.isInteger(v) && v >= 0)) d.hours.set(e[0], [e[1], e[2]]);
      }
      d.downs = nums(x.d, MAX_MARKS);
      d.ups = nums(x.u, MAX_MARKS);
      d.gaps = nums(x.g, MAX_GAPS);
      this._prune(d);
    }
  }
}

module.exports = { DeviceTracker, median, HOUR_MS, KEEP_HOURS };
