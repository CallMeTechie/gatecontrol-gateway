'use strict';

// Notleitung: Datenzähler mit Begrenzung – rein (Uhr und Zählerstände kommen von außen).
//
// Gezählt wird der Verkehr über die eigene zweite Adresse (iptables-Zähler, sonst der
// WireGuard-Zähler im Notbetrieb). add() nimmt den neuen Rohstand der Zähler und rechnet die
// Differenz an; ein kleinerer Stand (Zähler neu angelegt, Neustart) zählt als Neubeginn.
// Tag und Monat nach der Ortszeit des Gateways (Zeitzone vom Server).
//
// Begrenzung (limitMb im Monat, 0 = ohne): ab 80 % einmal je Monat `volume` mit level 'warn',
// ab 100 % einmal `volume` mit level 'exhausted' – dann pausiert der Tunnel über die
// Ersatzleitung; Heartbeat, Alarme und Steuerung laufen weiter (sie sind klein, docs).

const WARN_RATIO = 0.8;
const MB = 1024 * 1024;

function pad(n) { return String(n).padStart(2, '0'); }
function dayKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function monthKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }

class Volume {
  constructor(saved = null, now = Date.now()) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
    this.day = typeof s.day === 'string' ? s.day : dayKey(now);
    this.month = typeof s.month === 'string' ? s.month : monthKey(now);
    this.dayBytes = n(s.dayBytes);
    this.monthBytes = n(s.monthBytes);
    this.warned = s.warned === true;
    this.exhausted = s.exhausted === true;
    this.lastRaw = null; // Rohstand der Zähler beim letzten Lesen (nicht gespeichert: Zähler beginnen nach Neustart neu)
    this._roll(now);
  }

  _roll(now) {
    const d = dayKey(now);
    const m = monthKey(now);
    if (d !== this.day) { this.day = d; this.dayBytes = 0; }
    if (m !== this.month) { this.month = m; this.monthBytes = 0; this.warned = false; this.exhausted = false; }
  }

  /** Neuer Rohstand (Bytes seit Anlegen der Zähler) → angerechnete Bytes. */
  add(raw, now) {
    this._roll(now);
    if (!Number.isFinite(raw) || raw < 0) return 0;
    let delta = 0;
    if (this.lastRaw === null) delta = 0;
    else if (raw >= this.lastRaw) delta = raw - this.lastRaw;
    else delta = raw; // Zähler neu
    this.lastRaw = raw;
    this.dayBytes += delta;
    this.monthBytes += delta;
    return delta;
  }

  /** Bytes direkt anrechnen (Schätzung ohne Zähler). */
  addBytes(n, now) {
    this._roll(now);
    if (!Number.isFinite(n) || n <= 0) return;
    this.dayBytes += Math.round(n);
    this.monthBytes += Math.round(n);
  }

  /** Grenzen prüfen → Ereignisse [{ kind: 'volume', level, bytes, limitBytes }] (je Monat höchstens eins je Stufe). */
  check(limitMb, now) {
    this._roll(now);
    const events = [];
    if (!limitMb) { this.exhausted = false; return events; }
    const limit = limitMb * MB;
    if (this.monthBytes >= limit) {
      if (!this.exhausted) { this.exhausted = true; this.warned = true; events.push({ kind: 'volume', level: 'exhausted', bytes: this.monthBytes, limitBytes: limit, at: now }); }
    } else {
      // Limit erhöht: die Sperre fällt sofort
      this.exhausted = false;
      if (this.monthBytes >= limit * WARN_RATIO && !this.warned) { this.warned = true; events.push({ kind: 'volume', level: 'warn', bytes: this.monthBytes, limitBytes: limit, at: now }); }
    }
    return events;
  }

  toJSON() {
    return { day: this.day, month: this.month, dayBytes: this.dayBytes, monthBytes: this.monthBytes, warned: this.warned, exhausted: this.exhausted };
  }
}

module.exports = { Volume, dayKey, monthKey, WARN_RATIO, MB };
