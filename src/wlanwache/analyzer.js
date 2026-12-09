'use strict';

// Funk-Sensor „wlanwache“: zählt Deauth- (12) und Disassoc-Frames (10) gegen die eigenen BSSIDs in
// einem gleitenden 10-s-Fenster (aus den Sekunden-Zeilen von gc-wlanwache) und entscheidet über eine
// Häufung (docs/wlanguard.md „Stufe 2“). Rein, ohne Zeitgeber und Ein-/Ausgabe – für Tests.
//
//   Empfindlichkeit  Häufung (10 s, je BSSID)
//   low              ≥ 50 Frames oder ≥ 20 an Broadcast
//   medium           ≥ 20 Frames oder ≥ 5 an Broadcast   (Standard)
//   high             ≥ 8 Frames  oder ≥ 2 an Broadcast
//
// Fälschung: Signalstärke der Deauths ≥ 15 dB neben der der Beacons derselben BSSID → `spoofed`
// (Hinweis, löst allein nichts aus). Je Häufung ein Ereignis `deauth` beim Beginn, solange sie anhält
// höchstens alle 60 s ein weiteres mit den stärksten Werten seitdem; vorbei nach 30 s unter der Schwelle.

const WINDOW_S = 10;
const SPOOF_DB = 15;
const REPEAT_S = 60;
const QUIET_S = 30;
const HOUR_S = 3600;
const THRESHOLDS = Object.freeze({
  low: Object.freeze({ frames: 50, broadcast: 20 }),
  medium: Object.freeze({ frames: 20, broadcast: 5 }),
  high: Object.freeze({ frames: 8, broadcast: 2 }),
});

class Analyzer {
  constructor({ sensitivity = 'medium' } = {}) {
    this.setSensitivity(sensitivity);
    this.own = new Set();
    this.buckets = new Map();   // bssid → [{ sec, n, bcast, rsum, rn, reasons: Map }]
    this.beacon = new Map();    // bssid → { rssi (gleitend), lastSec, ch, freq }
    this.floods = new Map();    // bssid → { since, lastEmit, best, lastOver }
    this.hour = [];             // [{ sec, n }] Deauth/Disassoc gegen eigene BSSIDs, eine Stunde
    this.lastSec = null;
  }

  setSensitivity(s) { this.sensitivity = Object.prototype.hasOwnProperty.call(THRESHOLDS, s) ? s : 'medium'; }
  threshold() { return THRESHOLDS[this.sensitivity]; }

  setOwn(list) {
    this.own = new Set(list);
    for (const b of [...this.buckets.keys()]) if (!this.own.has(b)) this.buckets.delete(b);
    for (const b of [...this.floods.keys()]) if (!this.own.has(b)) this.floods.delete(b);
  }

  /** Beacon-Zeile: Signalstärke des eigenen APs als Vergleich (gleitend, nicht während einer Häufung). */
  beaconSeen(rec, sec) {
    if (!this.own.has(rec.bssid)) return;
    const cur = this.beacon.get(rec.bssid) || { rssi: null, lastSec: null, ch: null, freq: null };
    if (rec.rssi != null && !this.floods.has(rec.bssid)) cur.rssi = cur.rssi == null ? rec.rssi : Math.round((cur.rssi * 0.8 + rec.rssi * 0.2) * 10) / 10;
    cur.lastSec = sec;
    cur.ch = rec.ch || cur.ch;
    cur.freq = rec.freq || cur.freq;
    this.beacon.set(rec.bssid, cur);
  }

  deauthSeen(rec, sec) {
    if (!this.own.has(rec.bssid)) return;
    const list = this.buckets.get(rec.bssid) || [];
    let b = list.length && list[list.length - 1].sec === sec ? list[list.length - 1] : null;
    if (!b) { b = { sec, n: 0, bcast: 0, rsum: 0, rn: 0, reasons: new Map() }; list.push(b); }
    b.n += rec.n;
    b.bcast += rec.bcast;
    if (rec.rssi != null) { b.rsum += rec.rssi * rec.n; b.rn += rec.n; }
    b.reasons.set(rec.reason, (b.reasons.get(rec.reason) || 0) + rec.n);
    this.buckets.set(rec.bssid, list);
    const h = this.hour.length && this.hour[this.hour.length - 1].sec === sec ? this.hour[this.hour.length - 1] : null;
    if (h) h.n += rec.n; else this.hour.push({ sec, n: rec.n });
  }

  /** Deauth/Disassoc gegen eigene BSSIDs in der letzten Stunde. */
  lastHour(sec = this.lastSec) {
    if (sec == null) return 0;
    while (this.hour.length && this.hour[0].sec <= sec - HOUR_S) this.hour.shift();
    return this.hour.reduce((a, h) => a + h.n, 0);
  }

  /** Summe des Fensters einer BSSID bis einschließlich `sec`. */
  window(bssid, sec) {
    const list = (this.buckets.get(bssid) || []).filter((b) => b.sec > sec - WINDOW_S && b.sec <= sec);
    const sum = { frames: 0, broadcast: 0, rssi: null, reason: 0 };
    let rsum = 0;
    let rn = 0;
    const reasons = new Map();
    for (const b of list) {
      sum.frames += b.n;
      sum.broadcast += b.bcast;
      rsum += b.rsum;
      rn += b.rn;
      for (const [r, n] of b.reasons) reasons.set(r, (reasons.get(r) || 0) + n);
    }
    if (rn) sum.rssi = Math.round(rsum / rn);
    let best = -1;
    for (const [r, n] of reasons) if (n > best) { best = n; sum.reason = r; }
    return sum;
  }

  /**
   * Ende einer Sekunde (Zeile T): Fenster prüfen → Ereignisse [{ kind: 'deauth', bssid, channel, frames,
   * broadcast, rssi, beaconRssi, reason, spoofed, windowSec, atSec }]. `channel`: aktueller Kanal des Sensors.
   */
  tick(sec, channel = null) {
    this.lastSec = sec;
    for (const [bssid, list] of this.buckets) {
      while (list.length && list[0].sec <= sec - WINDOW_S) list.shift();
      if (!list.length && !this.floods.has(bssid)) this.buckets.delete(bssid);
    }
    const th = this.threshold();
    const out = [];
    for (const bssid of this.own) {
      const w = this.window(bssid, sec);
      const over = w.frames >= th.frames || w.broadcast >= th.broadcast;
      const f = this.floods.get(bssid);
      if (!over) {
        if (f && sec - f.lastOver >= QUIET_S) {
          // vorbei; ein stärkeres Fenster seit der letzten Meldung geht noch hinaus
          if (f.best && f.best.frames > f.emitted) out.push(this._event(bssid, f.best, channel));
          this.floods.delete(bssid);
        }
        continue;
      }
      const cur = { ...w, sec };
      if (!f) {
        this.floods.set(bssid, { since: sec, lastEmit: sec, lastOver: sec, best: null, emitted: w.frames });
        out.push(this._event(bssid, cur, channel));
        continue;
      }
      f.lastOver = sec;
      if (!f.best || w.frames > f.best.frames) f.best = cur;
      if (sec - f.lastEmit >= REPEAT_S && f.best) {
        out.push(this._event(bssid, f.best, channel));
        f.emitted = f.best.frames;
        f.lastEmit = sec;
        f.best = null;
      }
    }
    return out;
  }

  flooding() { return this.floods.size > 0; }

  _event(bssid, w, channel) {
    const b = this.beacon.get(bssid);
    const beaconRssi = b && b.rssi != null ? Math.round(b.rssi) : null;
    return {
      kind: 'deauth', bssid, channel: channel || (b && b.ch) || null, frames: w.frames, broadcast: w.broadcast,
      rssi: w.rssi, beaconRssi, reason: w.reason,
      spoofed: w.rssi != null && beaconRssi != null && Math.abs(w.rssi - beaconRssi) >= SPOOF_DB,
      windowSec: WINDOW_S, atSec: w.sec,
    };
  }
}

module.exports = { Analyzer, THRESHOLDS, WINDOW_S, SPOOF_DB, REPEAT_S, QUIET_S };
