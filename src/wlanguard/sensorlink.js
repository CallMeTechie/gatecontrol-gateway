'use strict';

// WLAN-Wächter, Stufe 2: Verbindung des Gateway-Prozesses zum Funk-Sensor „wlanwache“ (eigener
// Container, docs/wlanguard.md). Der Gateway-Prozess liest keine Funkdaten – er
//
//   * schreibt die Einstellungen (features.wlanguard.sensor) nach /gc-wlan/sensor.json,
//   * liest den Zustand /gc-wlan/state.json → telemetry.features.wlanguard.sensor und die Fähigkeit
//     `wlanguard-sensor` (Stick erkannt bzw. Sensor eingeschaltet),
//   * holt die Ereignisse /gc-wlan/events/*.json ab (deauth, channel, sensor_down, sensor_up), puffert
//     sie in /state/wlansensor.json und meldet sie an POST /api/v1/gateway/wlanguard (jede `id` wirkt
//     beim Server nur einmal),
//   * merkt, wenn der Dienst selbst nicht mehr meldet (Container weg): nach 2 min `sensor_down`
//     (source watchdog, reason service), wieder da → `sensor_up`,
//   * bittet im Pi-Image den Host, den Dienst anzulegen (gateway-state/wlan.json, wlan-start).

const fs = require('node:fs');
const path = require('node:path');
const logger = require('../logger');
const { readJson, writeJson } = require('../features/persist');
const { normalizeSensor } = require('./config');

const REPORT_PATH = '/api/v1/gateway/wlanguard';
const QUEUE_FILE = 'wlansensor.json';
const WANT_FILE = 'wlan.json';
const START_FLAG = 'wlan-start';
const FRESH_MS = 60_000;
const SERVICE_DOWN_MS = 120_000;
const START_FLAG_EVERY_MS = 10 * 60_000;
const TICK_MS = 5_000;
const MAX_QUEUE = 500;
const MAX_BATCH = 100;
const MAX_FILES = 200;
const KINDS = new Set(['deauth', 'channel', 'sensor_down', 'sensor_up']);
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

const str = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

class SensorLink {
  constructor({ reporter, stateDir = null, ctlDir = process.env.GC_WLAN_CTL || '/gc-wlan', hostProfile = null, now = Date.now }) {
    Object.assign(this, { reporter, stateDir, ctlDir, hostProfile, now });
    this.cfg = normalizeSensor(undefined);
    this.queue = [];
    this.state = null;          // letzter gültiger state.json
    this.stateAt = 0;           // wann zuletzt frisch gelesen
    this.enabledAt = now();
    this.serviceDown = false;   // eigenes sensor_down (Dienst meldet nicht)
    this.lastStartFlag = 0;
    this.lastCtl = null;
    this.seq = 0;
    this.bootId = Math.floor(now() / 1000).toString(36);
    this.timer = null;
    this.busy = false;
    if (stateDir) {
      const s = readJson(stateDir, QUEUE_FILE);
      if (s && Array.isArray(s.queue)) this.queue = s.queue.filter((e) => e && ID_RE.test(e.id) && KINDS.has(e.kind)).slice(-MAX_QUEUE);
      if (s && s.serviceDown === true) this.serviceDown = true;
    }
  }

  /** features.wlanguard.sensor aus dem Config-Pull (roh oder normalisiert). */
  apply(raw) {
    const cfg = normalizeSensor(raw);
    if (cfg.enabled && !this.cfg.enabled) this.enabledAt = this.now();
    this.cfg = cfg;
    this._writeCtl();
    this._writeWish();
    if (!this.timer) {
      this.timer = setInterval(() => { this.tick().catch((e) => logger.debug({ err: e.message }, 'wlansensor: tick failed')); }, TICK_MS);
      if (this.timer.unref) this.timer.unref();
    }
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  _ctlUsable() {
    try { return fs.statSync(this.ctlDir).isDirectory(); } catch { return false; }
  }

  _writeCtl() {
    if (!this._ctlUsable()) return;
    const text = JSON.stringify(this.cfg) + '\n';
    if (text === this.lastCtl) return;
    try { writeAtomic(path.join(this.ctlDir, 'sensor.json'), text); this.lastCtl = text; } catch (e) { logger.warn({ err: e.message }, 'wlansensor: sensor.json not written'); }
  }

  _writeWish() {
    if (!this.stateDir) return;
    const text = JSON.stringify({ want: this.cfg.enabled }) + '\n';
    const file = path.join(this.stateDir, WANT_FILE);
    try {
      let cur = null;
      try { cur = fs.readFileSync(file, 'utf8'); } catch { cur = null; }
      if (cur !== text) writeAtomic(file, text);
    } catch (e) { logger.debug({ err: e.message }, 'wlansensor: wlan.json not written'); }
  }

  _askHost() {
    if (!this.stateDir || !(this.hostProfile && this.hostProfile.wlan_start === true)) return;
    if (this.now() - this.lastStartFlag < START_FLAG_EVERY_MS) return;
    try {
      writeAtomic(path.join(this.stateDir, START_FLAG), JSON.stringify({ wlanwache: true, at: new Date(this.now()).toISOString() }) + '\n');
      this.lastStartFlag = this.now();
      logger.info('wlansensor: asked the host to start the wlanwache container');
    } catch (e) { logger.warn({ err: e.message }, 'wlansensor: wlan-start not written'); }
  }

  _readState() {
    if (!this._ctlUsable()) return;
    const s = readJson(this.ctlDir, 'state.json', 64 * 1024);
    if (!s || s.v !== 1 || !Number.isFinite(s.at)) return;
    if (!this.state || s.at >= this.state.at) { this.state = s; this.stateAt = this.now(); }
  }

  fresh() { return !!(this.state && this.now() - this.stateAt < FRESH_MS && this.now() - this.state.at < FRESH_MS + 30_000); }

  /** Ereignisse des Dienstes abholen (geprüft, unbekannte verworfen). */
  _collect() {
    const dir = path.join(this.ctlDir, 'events');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /^[0-9]{1,16}-[A-Za-z0-9._:-]{1,64}\.json$/.test(f)).sort().slice(0, MAX_FILES); } catch { return 0; }
    let n = 0;
    for (const f of files) {
      const ev = readJson(dir, f, 8 * 1024);
      try { fs.unlinkSync(path.join(dir, f)); } catch (_e) { /* schon weg */ }
      const clean = ev ? cleanEvent(ev) : null;
      if (!clean) continue;
      this.queue.push(clean);
      n++;
    }
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    return n;
  }

  _own(kind, extra) {
    this.seq += 1;
    this.queue.push({ id: `wl-${this.bootId}-${this.seq}`, kind, at: this.now(), ...extra });
  }

  /** Der Dienst selbst meldet nicht mehr (Container weg, hängt). */
  _service() {
    const now = this.now();
    if (!this.cfg.enabled) {
      // ausgeschaltet: ein eigener Alarm „Dienst meldet nicht“ endet
      if (this.serviceDown) { this.serviceDown = false; this._own('sensor_up', { source: 'watchdog', reason: 'off' }); }
      return;
    }
    const fresh = this.fresh();
    if (!fresh) this._askHost();
    const since = Math.max(this.enabledAt, this.stateAt || 0);
    if (!fresh && !this.serviceDown && now - since >= SERVICE_DOWN_MS) {
      this.serviceDown = true;
      this._own('sensor_down', { source: 'watchdog', reason: 'service' });
      logger.warn('wlansensor: the wlanwache service does not report');
    } else if (fresh && this.serviceDown) {
      this.serviceDown = false;
      this._own('sensor_up', { source: 'watchdog' });
    }
  }

  async _flush() {
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      const res = await this.reporter.post(REPORT_PATH, { events: batch });
      if (res.ok || res.status === 400) {
        if (!res.ok) logger.warn({ status: res.status }, 'wlansensor: report refused, events dropped');
        this.queue.splice(0, batch.length);
        continue;
      }
      throw new Error(`report failed${res.status ? `: HTTP ${res.status}` : `: ${res.error}`}`);
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this._writeCtl();
      this._readState();
      const n = this._collect();
      this._service();
      if (n) logger.info({ events: n }, 'wlansensor: events from the radio sensor');
      try { await this._flush(); } finally {
        if (this.stateDir) writeJson(this.stateDir, QUEUE_FILE, { queue: this.queue, serviceDown: this.serviceDown });
      }
    } finally { this.busy = false; }
  }

  /** Stick erkannt (frischer Zustand mit Stick) oder Sensor eingeschaltet → Fähigkeit `wlanguard-sensor`. */
  capable() {
    if (this.cfg.enabled) return true;
    return this.fresh() && !!(this.state.stick);
  }

  /** telemetry.features.wlanguard.sensor (Vertrag: docs/feature-wlan-guard.md) oder null. */
  telemetry() {
    const fresh = this.fresh();
    const s = fresh ? this.state : null;
    const stick = s ? (s.stick || s.lastStick) : (this.state ? (this.state.stick || this.state.lastStick) : null);
    if (!this.cfg.enabled && !(s && s.stick)) return null;
    let state;
    if (!s) state = 'down';
    else if (s.stick && s.stick.monitor === false) state = 'unsuitable';
    else if (s.state === 'off') state = 'off';
    else if (['running', 'scanning'].includes(s.state)) state = 'running';
    else if (s.state === 'starting') state = this.serviceDown || (s.restarts || 0) > 0 ? 'down' : 'running';
    else state = 'down';
    const st = stick && typeof stick === 'object' ? stick : {};
    const nets = s && Array.isArray(s.networks) ? s.networks : [];
    return {
      state,
      phase: s ? str(s.state, 16) : 'service',
      chip: str(st.chip, 40),
      bands: ['2.4', '5', '2.4+5'].includes(st.bands) ? st.bands : null,
      monitor: typeof st.monitor === 'boolean' ? st.monitor : null,
      driver: st.driver ? (st.external ? 'external' : 'kernel') : null,
      driverName: str(st.driver, 32),
      iface: str(st.iface, 15),
      since: s ? num(s.since, 1, 1e14) : null,
      lastSeen: num((s || this.state || {}).lastSeen, 1, 1e14),
      restarts: s ? num(s.restarts, 0, 1000) : null,
      reason: s ? str(s.reason, 32) : 'service',
      channel: s ? num(s.channel, 1, 196) : null,
      follow: s ? s.follow !== false : this.cfg.channel === 'follow',
      bssids: s && Array.isArray(s.own) ? s.own.length : 0,
      auto: s ? s.auto !== false : !this.cfg.bssids.length,
      networks: nets.slice(0, 16).filter((n) => n && MAC_RE.test(n.bssid)).map((n) => ({
        bssid: n.bssid, ssid: str(n.ssid, 32), band: ['2.4', '5'].includes(n.band) ? n.band : null,
        channel: num(n.channel, 1, 196), rssi: num(n.rssi, -120, 0), devices: num(n.devices, 0, 64) || 0,
        own: Array.isArray(s.own) && s.own.includes(n.bssid),
      })),
      scannedAt: s ? num(s.scannedAt, 1, 1e14) : null,
      scanning: !!(s && s.scanning),
      scan: s ? num(s.scanDone, 0, Number.MAX_SAFE_INTEGER) : null,
      flooding: !!(s && s.flooding),
      deauthHour: s ? num(s.deauthHour, 0, 1e9) : null,
      sensitivity: this.cfg.sensitivity,
      threshold: s && s.threshold ? { frames: num(s.threshold.frames, 1, 1000), broadcast: num(s.threshold.broadcast, 1, 1000), windowSec: 10 } : null,
      pending: this.queue.length,
    };
  }
}

/** Ein Ereignis des Dienstes → die Form für den Server (nur bekannte Felder) oder null. */
function cleanEvent(e) {
  if (!e || typeof e !== 'object' || !KINDS.has(e.kind) || typeof e.id !== 'string' || !ID_RE.test(e.id) || !Number.isFinite(e.at)) return null;
  const out = { id: e.id, kind: e.kind, at: Math.round(e.at) };
  const intIn = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
  if (e.kind === 'deauth') {
    if (!MAC_RE.test(e.bssid) || intIn(e.frames, 0, 1e7) == null) return null;
    Object.assign(out, {
      bssid: e.bssid, channel: intIn(e.channel, 1, 196), frames: e.frames, broadcast: intIn(e.broadcast, 0, 1e7) || 0,
      rssi: intIn(e.rssi, -120, 0), beaconRssi: intIn(e.beaconRssi, -120, 0), reason: intIn(e.reason, 0, 65535) || 0,
      spoofed: e.spoofed === true, windowSec: intIn(e.windowSec, 1, 600) || 10,
    });
  } else if (e.kind === 'channel') {
    out.from = intIn(e.from, 1, 196);
    out.to = intIn(e.to, 1, 196);
    if (!out.to) return null;
  } else {
    out.source = 'watchdog';
    if (typeof e.reason === 'string' && /^[a-z_]{1,32}$/.test(e.reason)) out.reason = e.reason;
  }
  return out;
}

module.exports = { SensorLink, cleanEvent, REPORT_PATH, QUEUE_FILE, WANT_FILE, START_FLAG, FRESH_MS, SERVICE_DOWN_MS };
