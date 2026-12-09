'use strict';

// WLAN-Wächter, Stufe 1: Ausfall-Wächter (Hausalarm – docs/wlanguard.md, Vertrag im Server
// docs/feature-wlan-guard.md). Prüft die vom Server gewählten Geräte alle `intervalSec`
// (Standard 15 s) und meldet, was sich ändert, an POST /api/v1/gateway/wlanguard:
//
//   1. Eintrag REACHABLE in der Nachbartabelle → da
//   2. sonst die bekannte Adresse gezielt prüfen: Unicast-mDNS-Anfrage → der Kernel prüft per
//      Unicast-ARP nach (wie Anwesenheit/Netzwerk-Wächter, kein Raw-Socket aus Node)
//   3. sonst ein Ping (iputils `ping`, NET_RAW hat der Container ohnehin; sonst TCP-Connect)
//
// „weg“ nach 3 Prüfungen ohne Antwort (≈ 45 s), mit langer Toleranz nach 6 (≈ 90 s). Lange
// Toleranz: `tolerance: 'long'` oder `auto` mit ≥ 2 Aussetzern in der Lernphase (`learnUntil`).
// Aussetzer = mindestens eine Prüfung ohne Antwort, danach wieder da. Sind ≥ `minDown` Geräte
// innerhalb von 60 s weg: `outage` (danach bei jeder Änderung erneut); sind alle wieder 60 s
// da: `clear`. Der Router (Default-Gateway) wird immer mitgeprüft, als Bezug für die Ursache.
// Läuft der Wächter auf der NAS, prüft er zusätzlich den Pi mit dem Funk-Sensor
// (`sensorGateway`): 3 Prüfungen weg → `sensor_down`, zurück → `sensor_up`.
//
// Nicht zugestellte Ereignisse (Internet weg) bleiben im Puffer /state/wlanguard.json (bis
// 500) und gehen später mit derselben `id` – der Server wertet jede `id` nur einmal.

const crypto = require('node:crypto');
const logger = require('../logger');
const { FeatureStatus, loop } = require('../features/status');
const { readJson, writeJson } = require('../features/persist');
const { normalizeWlanGuard } = require('./config');

const REPORT_PATH = '/api/v1/gateway/wlanguard';
const STATE_FILE = 'wlanguard.json';
const MISSES_NORMAL = 3;
const MISSES_LONG = 6;
const MISSES_SENSOR = 3;
const FLAKY_DROPOUTS = 2;
const OUTAGE_WINDOW_MS = 60_000;
const CLEAR_AFTER_MS = 60_000;
const MAX_QUEUE = 500;
const MAX_BATCH = 100;

class WlanGuard {
  constructor({ scanner, pinger, reporter, routerIp = () => null, stateDir = null, now = Date.now, bootId = null }) {
    Object.assign(this, { scanner, pinger, reporter, routerIp, stateDir, now });
    this.bootId = bootId || crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.status = new FeatureStatus(now);
    this.cfg = normalizeWlanGuard(undefined);
    this.devices = new Map();   // mac → { mac, tolerance, learnUntil, state, misses, since, downAt, dropouts }
    this.sensor = null;         // { mac, state, misses, since }
    this.ipCache = new Map();   // mac → ip
    this.router = { ip: null, up: null };
    this.outage = null;         // { startedAt, down: [mac], routerDown, allUpSince }
    this.queue = [];
    this.busy = false;
    this.loop = loop(() => this.tick(), () => this.cfg.intervalSec * 1000);
    this._restore();
  }

  _restore() {
    if (!this.stateDir) return;
    const s = readJson(this.stateDir, STATE_FILE);
    if (!s) return;
    this.dropouts = s.dropouts && typeof s.dropouts === 'object' ? s.dropouts : {};
    if (Array.isArray(s.queue)) this.queue = s.queue.filter((e) => e && typeof e.id === 'string' && typeof e.kind === 'string').slice(-MAX_QUEUE);
  }

  _save() {
    if (!this.stateDir) return;
    const dropouts = {};
    for (const d of this.devices.values()) if (d.dropouts) dropouts[d.mac] = d.dropouts;
    writeJson(this.stateDir, STATE_FILE, { dropouts, queue: this.queue });
  }

  /** Neue Einstellungen aus dem Config-Pull (`features.wlanguard`, schon normalisiert oder roh). */
  apply(raw) {
    const cfg = raw && raw.devices && typeof raw.minDown === 'number' ? raw : normalizeWlanGuard(raw);
    const was = this.cfg.enabled;
    this.cfg = cfg;
    this.status.setEnabled(cfg.enabled);
    const saved = this.dropouts || {};
    const want = new Set(cfg.enabled ? cfg.devices.map((d) => d.mac) : []);
    for (const mac of [...this.devices.keys()]) if (!want.has(mac)) { this.devices.delete(mac); this.ipCache.delete(mac); }
    for (const d of cfg.enabled ? cfg.devices : []) {
      const cur = this.devices.get(d.mac);
      if (cur) Object.assign(cur, { tolerance: d.tolerance, learnUntil: d.learnUntil });
      else this.devices.set(d.mac, { mac: d.mac, tolerance: d.tolerance, learnUntil: d.learnUntil, state: 'unknown', misses: 0, since: this.now(), downAt: null, dropouts: Number.isInteger(saved[d.mac]) ? saved[d.mac] : 0 });
    }
    const sg = cfg.enabled ? cfg.sensorGateway : null;
    if (!sg) this.sensor = null;
    else if (!this.sensor || this.sensor.mac !== sg.mac) this.sensor = { mac: sg.mac, state: 'unknown', misses: 0, since: this.now() };
    if (!cfg.enabled) { this.outage = null; this.queue = []; this._save(); }
    if (cfg.enabled && !was) this.loop.start(5_000);
    else if (!cfg.enabled && was) this.loop.stop();
  }

  stop() { this.loop.stop(); }

  /** Lange Toleranz? 'long', oder 'auto' mit genug Aussetzern in der Lernphase. */
  longTolerance(d) {
    if (d.tolerance === 'long') return true;
    if (d.tolerance === 'normal') return false;
    return d.dropouts >= FLAKY_DROPOUTS;
  }

  _id() { this.seq += 1; return `${this.bootId}-${this.seq}`; }

  /** Wer antwortet gerade? → { seen: Set(mac), routerUp: bool|null } */
  async _detect(macs) {
    const seen = new Set();
    const tracked = new Set(macs);
    const routerIp = this.routerIp();
    let routerUp = null;
    const neigh = await this.scanner.readNeighbors();
    for (const e of neigh) {
      if (routerIp && e.ip === routerIp && e.state === 'REACHABLE') routerUp = true;
      if (!e.mac || !tracked.has(e.mac)) continue;
      if (e.state === 'REACHABLE') seen.add(e.mac);
      if (e.ip) this.ipCache.set(e.mac, e.ip);
    }
    const missing = macs.filter((m) => !seen.has(m) && this.ipCache.has(m));
    if (missing.length) {
      const r = await this.scanner.probe(missing.map((m) => this.ipCache.get(m)));
      for (const [ip, mac] of r.online) if (tracked.has(mac)) { seen.add(mac); this.ipCache.set(mac, ip); }
    }
    const pings = macs.filter((m) => !seen.has(m) && this.ipCache.has(m));
    const tasks = pings.map((m) => this.pinger.ping(this.ipCache.get(m), 1).then((p) => { if (p && p.received > 0) seen.add(m); }, () => {}));
    if (routerIp && routerUp !== true) tasks.push(this.pinger.ping(routerIp, 1).then((p) => { routerUp = !!(p && p.received > 0); }, () => { routerUp = false; }));
    await Promise.all(tasks);
    return { seen, routerUp };
  }

  /**
   * Zustände fortschreiben → neue Ereignisse. Rein (ohne Netz), für Tests.
   * seen: Set der MACs mit Antwort, routerUp: true|false|null.
   */
  transitions(seen, now, routerUp = null) {
    const events = [];
    this.router.up = routerUp;
    for (const d of this.devices.values()) {
      const learning = d.learnUntil > now;
      if (seen.has(d.mac)) {
        // ein Aussetzer: Prüfungen ohne Antwort, danach wieder da (zählt nur in der Lernphase)
        if (d.misses > 0 && learning && d.state !== 'unknown') d.dropouts += 1;
        if (d.state === 'down') events.push({ id: this._id(), kind: 'device_up', mac: d.mac, at: now });
        if (d.state !== 'up') { d.state = 'up'; d.since = now; d.downAt = null; }
        d.misses = 0;
        continue;
      }
      d.misses += 1;
      const limit = this.longTolerance(d) ? MISSES_LONG : MISSES_NORMAL;
      if (d.misses >= limit && d.state !== 'down') {
        d.state = 'down';
        d.since = now;
        d.downAt = now;
        events.push({ id: this._id(), kind: 'device_down', mac: d.mac, tolerance: this.longTolerance(d) ? 'long' : 'normal', at: now });
      }
    }
    events.push(...this._outage(now, routerUp));
    if (this.sensor) {
      const s = this.sensor;
      if (seen.has(s.mac)) {
        if (s.state === 'down') events.push({ id: this._id(), kind: 'sensor_up', source: 'watch', mac: s.mac, at: now });
        if (s.state !== 'up') { s.state = 'up'; s.since = now; }
        s.misses = 0;
      } else {
        s.misses += 1;
        if (s.misses >= MISSES_SENSOR && s.state !== 'down') {
          s.state = 'down';
          s.since = now;
          events.push({ id: this._id(), kind: 'sensor_down', source: 'watch', mac: s.mac, reason: 'unreachable', at: now });
        }
      }
    }
    return events;
  }

  _outage(now, routerUp) {
    const down = [...this.devices.values()].filter((d) => d.state === 'down');
    const downMacs = down.map((d) => d.mac).sort();
    const routerDown = routerUp === false;
    if (!this.outage) {
      // ≥ minDown Geräte innerhalb von 60 s weg
      const recent = down.filter((d) => d.downAt != null && now - d.downAt <= OUTAGE_WINDOW_MS);
      if (!this.devices.size || recent.length < this.cfg.minDown) return [];
      const startedAt = Math.min(...recent.map((d) => d.downAt));
      this.outage = { startedAt, down: downMacs, routerDown, allUpSince: null };
      return [{ id: this._id(), kind: 'outage', down: downMacs, routerDown, startedAt, at: now }];
    }
    const o = this.outage;
    const out = [];
    if (downMacs.join() !== o.down.join() || (downMacs.length && routerDown !== o.routerDown)) {
      o.down = downMacs;
      o.routerDown = routerDown;
      out.push({ id: this._id(), kind: 'outage', down: downMacs, routerDown, startedAt: o.startedAt, at: now });
    }
    // alle zurück: erst nach 60 s ohne neuen Ausfall die Entwarnung
    const allUp = [...this.devices.values()].every((d) => d.state === 'up');
    if (!allUp) o.allUpSince = null;
    else if (o.allUpSince == null) o.allUpSince = now;
    else if (now - o.allUpSince >= CLEAR_AFTER_MS) {
      out.push({ id: this._id(), kind: 'clear', startedAt: o.startedAt, at: now });
      this.outage = null;
    }
    return out;
  }

  async _flush() {
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      const res = await this.reporter.post(REPORT_PATH, { events: batch });
      if (res.ok || res.status === 400) {
        // 400: der Server lehnt die Form ab – nie erneut senden
        if (!res.ok) logger.warn({ status: res.status }, 'wlanguard: report refused, events dropped');
        this.queue.splice(0, batch.length);
        continue;
      }
      throw new Error(`report failed${res.status ? `: HTTP ${res.status}` : `: ${res.error}`}`);
    }
  }

  async tick() {
    if (!this.cfg.enabled || this.busy) return;
    this.busy = true;
    this.status.start();
    try {
      const macs = [...this.devices.keys()];
      if (this.sensor) macs.push(this.sensor.mac);
      const { seen, routerUp } = await this._detect(macs);
      const events = this.transitions(seen, this.now(), routerUp);
      if (events.length) {
        this.queue.push(...events);
        if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
        logger.info({ events: events.map((e) => e.kind) }, 'wlanguard: state changed');
      }
      try { await this._flush(); } finally { this._save(); }
      this.status.ok();
    } catch (err) {
      this.status.fail(err);
      logger.warn({ err: err.message }, 'wlanguard: check failed');
    } finally {
      this.busy = false;
    }
  }

  telemetry() {
    const now = this.now();
    const devices = [...this.devices.values()].map((d) => ({
      mac: d.mac, state: d.state, since: d.since, misses: d.misses, dropouts: d.dropouts,
      learning: d.learnUntil > now, tolerance: this.longTolerance(d) ? 'long' : 'normal',
    }));
    return this.status.snapshot({
      intervalSec: this.cfg.intervalSec,
      watched: devices.length,
      down: devices.filter((d) => d.state === 'down').length,
      pending: this.queue.length,
      router: { up: this.router.up },
      devices,
      sensorGateway: this.sensor ? { mac: this.sensor.mac, state: this.sensor.state } : null,
    });
  }
}

module.exports = { WlanGuard, REPORT_PATH, STATE_FILE, MISSES_NORMAL, MISSES_LONG, FLAKY_DROPOUTS, OUTAGE_WINDOW_MS, CLEAR_AFTER_MS };
