'use strict';

// Ereignisse für die Zeitleiste „Was ist passiert?“ (docs/radio.md „Zigbee-Diagnose“):
// Ringpuffer nur im Arbeitsspeicher, 48 Stunden, höchstens 5000 Einträge. Der Server
// holt sie nur, wenn jemand die Zeitleiste ansieht (POST /api/radio/zigbee/events).
//
// Eintrag: { t: ISO mit Millisekunden, kind: trigger|rule|state|reach|cmd, ieee?, rule?, value }
// value: Zahl, bool, Text ≤ 80 oder Objekt mit höchstens 8 einfachen Werten.

const KINDS = new Set(['trigger', 'rule', 'state', 'reach', 'cmd']);
const MAX_AGE_MS = 48 * 3600_000;
const MAX_EVENTS = 5000;
const MAX_KEYS = 8;
const MAX_TEXT = 80;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 2000;
const MAC_RE = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/;
const KEY_RE = /^[A-Za-z0-9_]{1,32}$/;

function cleanText(s) {
  let out = '';
  for (const ch of String(s)) {
    const c = ch.charCodeAt(0);
    out += c < 32 || c === 127 ? ' ' : ch;
  }
  return out.trim().slice(0, MAX_TEXT);
}

function simple(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return cleanText(v);
  return undefined;
}

/** Wert auf das erlaubte Maß bringen (undefined = nichts Brauchbares). */
function cleanValue(v) {
  const s = simple(v);
  if (s !== undefined) return s;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    if (n >= MAX_KEYS) break;
    if (!KEY_RE.test(k)) continue;
    const c = simple(x);
    if (c === undefined || c === null) continue;
    out[k] = c;
    n++;
  }
  return n ? out : undefined;
}

class EventRing {
  constructor({ now = Date.now, maxEvents = MAX_EVENTS, maxAgeMs = MAX_AGE_MS } = {}) {
    Object.assign(this, { now, maxEvents, maxAgeMs });
    this.items = [];
    this.head = 0;            // Index des ältesten Eintrags (Ring)
  }

  get size() { return this.items.length - this.head; }

  /** Ereignis anhängen; `at` (ms) darf vom Gerät kommen (z. B. Regel-Zeit), Standard jetzt. */
  push({ kind, ieee = null, rule = null, value, at = null }) {
    if (!KINDS.has(kind)) return false;
    const v = cleanValue(value);
    if (v === undefined) return false;
    const ms = Number.isFinite(at) ? at : this.now();
    const e = { t: new Date(ms).toISOString(), ms, kind };
    if (typeof ieee === 'string' && MAC_RE.test(ieee)) e.ieee = ieee;
    if (rule !== null && rule !== undefined) e.rule = cleanText(rule).slice(0, 32);
    e.value = v;
    this.items.push(e);
    this._trim();
    return true;
  }

  _trim() {
    const cut = this.now() - this.maxAgeMs;
    while (this.size > this.maxEvents) this.head++;
    while (this.size && this.items[this.head].ms < cut) this.head++;
    // Speicher ab und zu zurückgeben (nicht bei jedem Eintrag umkopieren)
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  /**
   * Einträge in zeitlicher Reihenfolge (die neuesten `limit`, wenn es mehr sind).
   * since: ISO oder ms (ausschließlich), ieee: eine MAC oder Liste (≤ 32).
   */
  query({ since = null, ieee = null, limit = DEFAULT_LIMIT } = {}) {
    this._trim();
    let from = -Infinity;
    if (typeof since === 'number' && Number.isFinite(since)) from = since;
    else if (typeof since === 'string' && since) { const p = Date.parse(since); if (Number.isFinite(p)) from = p; }
    const want = ieee == null ? null : new Set((Array.isArray(ieee) ? ieee : [ieee]).slice(0, 32).map((x) => String(x).toLowerCase()));
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT;
    const out = [];
    for (let i = this.items.length - 1; i >= this.head && out.length < n; i--) {
      const e = this.items[i];
      if (e.ms <= from) continue;
      if (want && !(e.ieee && want.has(e.ieee))) continue;
      out.push(e);
    }
    out.reverse();
    // Ereignisse mit Gerätezeit (Regeln) können älter sein als ihre Nachbarn: nach Zeit sortieren
    out.sort((a, b) => a.ms - b.ms);
    return out.map(({ ms, ...rest }) => rest); // eslint-disable-line no-unused-vars
  }

  clear() { this.items = []; this.head = 0; }
}

module.exports = { EventRing, cleanValue, MAX_EVENTS, MAX_AGE_MS, MAX_LIMIT, DEFAULT_LIMIT, KINDS };
