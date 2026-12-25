'use strict';

// Verlauf je Zigbee-Gerät für die Diagnose (docs/radio.md „Zigbee-Diagnose“):
//   * erreichbar ja/nein und „Aussetzer“ (Wechsel erreichbar → nicht erreichbar),
//     aus der Abfrage alle 60 s und in Echtzeit aus dem WebSocket von deCONZ,
//   * Ausfälle als Zeitspannen (von – bis): „weg“ ist ein Gerät erst ab 10 Min. am Stück,
//     kürzere Ausfälle zählen als kurze Aussetzer; Zeiten, die der Aufrufer als eigene
//     Ereignisse des Gateways meldet (ignore), zählen gar nicht,
//   * Verlauf 7 Tage stündlich (je Stunde: war das Gerät mindestens 10 Min. am Stück weg?),
//   * zuletzt gesehen und der übliche Meldeabstand (Median der letzten Abstände),
//   * Batterie.
// Klein und in /state gesichert (radio-diag.json), damit ein Neustart des Gateways
// den Verlauf nicht löscht.

const HOUR_MS = 3600_000;
const KEEP_HOURS = 168;
const KEEP_MS = 7 * 24 * HOUR_MS;
const MAX_MARKS = 200;          // Aussetzer/Rückkehr/Ausfälle je Gerät in 7 Tagen
const LONG_MS = 10 * 60_000;    // ab so lange am Stück nicht erreichbar gilt ein Gerät als „weg“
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
      d = { reachable: null, lastSeen: null, battery: null, hours: new Map(), downs: [], ups: [], gaps: [], outs: [], downSince: null };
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
    // Ausfall als Zeitspanne: beginnt mit der ersten Meldung „nicht erreichbar“, endet mit „erreichbar“
    if (!reachable && d.downSince === null) d.downSince = at;
    if (reachable && d.downSince !== null) {
      if (at >= d.downSince) d.outs.push([d.downSince, at]);
      d.downSince = null;
      this._prune(d);
    }
    if (before === true && reachable === false) { d.downs.push(at); this._prune(d); return 'down'; }
    if (before === false && reachable === true) { d.ups.push(at); this._prune(d); return 'up'; }
    return null;
  }

  /** Stunde des Verlaufs: [Anzahl nicht erreichbar, Anzahl Meldungen] (die Meldungen sagen, ob es Daten gibt). */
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
    d.outs = d.outs.filter((o) => o[1] >= cut).slice(-MAX_MARKS);
    const minHour = hourOf(this.now()) - KEEP_HOURS;
    for (const h of d.hours.keys()) if (h <= minHour) d.hours.delete(h);
  }

  /** Geräte, die deCONZ nicht mehr kennt, vergessen. */
  keepOnly(macs) {
    const keep = new Set(macs);
    for (const mac of [...this.devices.keys()]) if (!keep.has(mac)) this.devices.delete(mac);
  }

  /** Aussetzer in den letzten `ms` Millisekunden (ohne die, deren Beginn `ignore(ms)` als eigenes Ereignis meldet). */
  flaps(mac, ms = 24 * HOUR_MS, ignore = null) {
    const d = this.devices.get(mac);
    if (!d) return 0;
    const cut = this.now() - ms;
    return d.downs.filter((x) => x >= cut && !(ignore && ignore(x))).length;
  }

  /**
   * Ausfälle der letzten 7 Tage, älteste zuerst: [{ start, end, ms, open }] – ein laufender Ausfall mit
   * end = jetzt und open = true. Ohne die, deren Beginn `ignore(ms)` als eigenes Ereignis des Gateways meldet.
   */
  outages(mac, ignore = null) {
    const d = this.devices.get(mac);
    if (!d) return [];
    const now = this.now();
    const out = d.outs.map(([start, end]) => ({ start, end, ms: end - start, open: false }));
    if (d.downSince !== null) out.push({ start: d.downSince, end: Math.max(now, d.downSince), ms: Math.max(0, now - d.downSince), open: true });
    return out.filter((o) => o.end >= now - KEEP_MS && !(ignore && ignore(o.start)));
  }

  /** Kurze Aussetzer (abgeschlossen, kürzer als 10 Min.) in den letzten `ms` Millisekunden. */
  shortDrops(mac, ms = 24 * HOUR_MS, ignore = null) {
    const cut = this.now() - ms;
    return this.outages(mac, ignore).filter((o) => !o.open && o.ms < LONG_MS && o.start >= cut).length;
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

  /**
   * 168 Zeichen, älteste Stunde zuerst: '0' in der Stunde weg (ein Ausfall von mindestens 10 Min. am Stück
   * berührt sie), '1' erreichbar (kurze Aussetzer zählen hier nicht), '-' keine Daten.
   */
  history(mac, ignore = null) {
    const d = this.devices.get(mac);
    const end = hourOf(this.now());
    const first = end - KEEP_HOURS + 1;
    const down = new Set();
    for (const o of this.outages(mac, ignore)) {
      if (o.ms < LONG_MS) continue;
      for (let h = Math.max(first, hourOf(o.start)); h <= Math.min(end, hourOf(o.end)); h++) down.add(h);
    }
    let out = '';
    for (let h = first; h <= end; h++) {
      const v = d ? d.hours.get(h) : null;
      out += !v || !v[1] ? '-' : (down.has(h) ? '0' : '1');
    }
    return out;
  }

  toJSON() {
    const out = {};
    for (const [mac, d] of this.devices) {
      this._prune(d);
      out[mac] = { r: d.reachable, s: d.lastSeen, b: d.battery, h: [...d.hours].map(([h, v]) => [h, v[0], v[1]]), d: d.downs, u: d.ups, g: d.gaps, o: d.outs, o0: d.downSince };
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
      if (Array.isArray(x.o)) {
        d.outs = x.o.filter((o) => Array.isArray(o) && o.length === 2 && Number.isFinite(o[0]) && Number.isFinite(o[1]) && o[1] >= o[0]).slice(-MAX_MARKS).map((o) => [o[0], o[1]]);
        d.downSince = d.reachable === false && Number.isFinite(x.o0) ? x.o0 : null;
      } else {
        // Zustand einer älteren Fassung: Ausfälle aus Aussetzer und Rückkehr zusammensetzen
        const ups = d.ups.slice().sort((a, b) => a - b);
        for (const s of d.downs.slice().sort((a, b) => a - b)) {
          const e = ups.find((u) => u >= s);
          if (e !== undefined) d.outs.push([s, e]);
          else if (d.reachable === false) d.downSince = s;
        }
      }
      this._prune(d);
    }
  }
}

module.exports = { DeviceTracker, median, HOUR_MS, KEEP_HOURS, LONG_MS };
