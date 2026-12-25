'use strict';

// Zigbee-Diagnose (docs/radio.md „Zigbee-Diagnose“, Capabilities radio-diag, radio-channel,
// radio-netmap). Hängt an RadioService (radio.js) und rechnet auf dem Gateway:
//
//   * Geräte: erreichbar, Aussetzer, zuletzt gesehen, Batterie, Verlauf 7 Tage (tracker.js) –
//     aus der Abfrage alle 60 s und in Echtzeit aus dem WebSocket von deCONZ (deconzWs.js)
//   * Zeitleiste: Auslöser, Regeln, Zustände, Erreichbarkeit im Ringpuffer (events.js, 48 h, 5000)
//   * Regeln von deCONZ: letzte Auslösung und Zähler
//   * deCONZ-Neustarts und Trennungen des Funkmoduls; neu verbinden, wenn das Funkmodul länger
//     als 2 Min. getrennt ist (höchstens 3-mal in 24 h, danach nur noch der Befund)
//   * Pi: USB 3, Unterspannung, eigenes WLAN, WLAN der Umgebung etwa alle 6 h (host.js; je Lauf ±60 Min.
//     Zufallsversatz, damit der Scan kein Tagesmuster erzeugt)
//   * eigene Ereignisse (WLAN-Scan, Sicherung, deCONZ-Neustart, Funkmodul getrennt) ±2 Min.: Ausfälle, die
//     darin beginnen, zählen nicht als Aussetzer
//   * Note und Befunde alle 15 Min. (score.js), Kanalvorschlag (channel.js), geführter
//     Kanalwechsel (channelJob.js), Sicherung einmal pro Woche (firmware.js, die letzten 3)
//   * zigbee2mqtt: Netzwerkkarte auf Knopfdruck (höchstens alle 10 Min.)
//
// Zustand, der einen Neustart überstehen soll, liegt in /state/radio-diag.json (klein).

const fs = require('node:fs');
const path = require('node:path');
const { EventRing } = require('./events');
const { DeviceTracker } = require('./tracker');
const { DeconzSocket } = require('./deconzWs');
const { ChannelJob } = require('./channelJob');
const { planChannel, ALLOWED } = require('./channel');
const { evaluate } = require('./score');
const host = require('./host');
const { macOf, WS_PORT } = require('../zigbee');
const { macOfIeee } = require('../z2m');
const { clean } = require('../detect');
const { loop } = require('../../features/status');
const logger = require('../../logger');

const STATE_FILE = 'radio-diag.json';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const EVAL_MS = 15 * MIN;
const SAVE_MS = 15 * MIN;
const WIFI_MS = 6 * HOUR;
const WIFI_JITTER_MS = HOUR;       // je Lauf ± so viel, damit der Scan nicht jeden Tag zur selben Uhrzeit läuft
const OWN_MARGIN_MS = 2 * MIN;     // eigene Ereignisse ± so viel
const MAX_OWN = 500;
const WIFI_MIN_GAP_MS = MIN;
const WATCH_MS = 5_000;
const RF_RECONNECT_MS = 2 * MIN;
const RECONNECT_MAX = 3;
const RESTART_DEDUP_MS = 2 * MIN;
const CONTROL_QUIET_MS = 3 * MIN;
const BACKUP_EVERY_MS = 7 * DAY;
const BACKUP_RETRY_MS = 6 * HOUR;
const NETMAP_EVERY_MS = 10 * MIN;
const NETMAP_TIMEOUT_MS = 2 * MIN;
const RULES_DEBOUNCE_MS = 2_000;
const MAX_RULES = 64;
const MAX_NODES = 256;
const MAX_LINKS = 1024;
// Auslöser einer Kette (Sensor-Zustände); reine Messwerte (Temperatur, Strom …) gehen nicht in die Zeitleiste
const TRIGGER_KEYS = ['buttonevent', 'presence', 'open', 'vibration', 'water', 'fire', 'alarm', 'carbonmonoxide', 'tampered', 'gesture', 'action', 'dark'];
const LIGHT_KEYS = ['on', 'bri', 'ct', 'colormode'];

const isSkippedSensor = (r) => { const t = String((r && r.type) || ''); return /^CLIP/.test(t) || t === 'Daylight' || (r && r.modelid === 'PHDL00'); };
const parseSeen = (v) => {
  if (typeof v !== 'string' || !v || v === 'none') return null;
  const ms = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(v) ? v : `${v}Z`);
  return Number.isFinite(ms) ? ms : null;
};

class RadioDiag {
  constructor({ zigbee, z2m, client, firmware, touchlink, stack = () => 'deconz', ble = () => false, stateDir = null, sysRoot = '/sys', now = Date.now, sleep,
    scanWifi = host.scanWifi, wsConnect = null, lanWifi = null, random = Math.random }) {
    Object.assign(this, { zigbee, z2m, client, firmware, touchlink, stack, ble, stateDir, sysRoot, now, scanWifiFn: scanWifi, lanWifi, random });
    this.events = new EventRing({ now });
    this.tracker = new DeviceTracker({ now });
    this.devs = new Map();             // mac → { mac, name, kind, power, lowbattery }
    this.ids = new Map();              // 'lights/3' → mac (WebSocket ohne uniqueid)
    this.rules = new Map();            // id → { id, name, lastTriggered, count, status }
    this.rulesKnown = false;
    this.restarts = [];                // [{ at, reason: exit | rf_lost | auto_reconnect }]
    this.reconnects = [];              // ms, eigene Neustarts wegen getrenntem Funkmodul
    this.reconnectLimitLogged = false;
    this.uv = [];                      // ms, Unterspannung neu erkannt
    this.uvNow = false;
    this.upSince = null;
    this.rfDownSince = null;
    this.rfLossLogged = false;
    this.rfSince = null;
    this.watch = { state: null, alive: null, down: false };
    this.wifi = null;                  // letzte Messung (ohne Namen/Adressen)
    this.wifiTried = 0;
    this.wifiNext = 0;                 // nächster WLAN-Scan (ms), mit Zufallsversatz
    this.wifiRunning = null;
    this.own = [];                     // [Beginn, Ende] (ms): eigene Ereignisse des Gateways, 7 Tage
    this.rfLostAt = null;
    this.last = null;                  // letzte Auswertung
    this.lastEval = 0;
    this.lastSave = 0;
    this.lastBackupTry = 0;
    this.backupRunning = false;
    this.rulesTimer = null;
    this.rulesAt = 0;
    this.wsEverUp = false;
    this.wsDownAt = null;
    this.netmapState = { state: 'idle', at: null, nodes: [], links: [], error: null };
    this.netmapAt = 0;
    this.channel = new ChannelJob({
      zigbee, client, stateDir, now, ...(sleep ? { sleep } : {}),
      backup: () => this._ownWhile(() => this.firmware.snapshot()),
      locked: () => this._channelLock(),
      lastSeen: (mac) => this.tracker.lastSeen(mac),
    });
    this.socket = new DeconzSocket({
      port: () => (this.zigbee.info && this.zigbee.info.wsPort) || WS_PORT,
      onEvent: (m) => this.onWsEvent(m),
      onState: (up) => this._wsState(up),
      ...(wsConnect ? { connect: wsConnect } : {}),
    });
    this.watchLoop = loop(() => this.watchService(), () => WATCH_MS);
    this.started = false;
    this._load();
  }

  _deconz() { return this.stack() !== 'zigbee2mqtt'; }

  start() {
    if (this.started) return;
    this.started = true;
    this.watchLoop.start(WATCH_MS);
    this.channel.resume();
  }

  stop() {
    this.started = false;
    this.watchLoop.stop();
    this.socket.stop();
    if (this.rulesTimer) { clearTimeout(this.rulesTimer); this.rulesTimer = null; }
    this._save();
  }

  // ─── Abfrage alle 60 s (radio.js nach zigbee.tick) ──────────────────────
  async afterPoll() {
    try {
      if (this._deconz()) await this._pollDeconz();
      else this._pollZ2m();
      this._sampleUndervoltage();
      this.channel.tick();
      this._weeklyBackup();
      if (this.now() >= this._wifiDue() && this._zigbeeOn()) this.scanWifi().catch(() => {});
      if (this.now() - this.lastEval >= EVAL_MS && this._zigbeeOn()) this.evaluate();
      if (this.now() - this.lastSave >= SAVE_MS) this._save();
    } catch (e) { logger.warn({ err: e.message }, 'radio: zigbee diagnosis tick failed'); }
  }

  _zigbeeOn() { return this._deconz() ? this.zigbee.reachable : !!(this.z2m && this.z2m.running && this.z2m.running()); }

  async _pollDeconz() {
    const z = this.zigbee;
    // WebSocket nur, solange deCONZ läuft (sonst ruhig warten)
    if (z.want() && z.reachable) this.socket.start(); else if (!z.want()) this.socket.stop();
    if (!z.reachable) return;
    this._rfTrack();
    if (!z.raw) return;
    this._takeDevices(z.raw.lights, z.raw.sensors);
    await this._pollRules();
  }

  /** lights + sensors → Geräte (je MAC einmal), Erreichbarkeit, zuletzt gesehen, Batterie. */
  _takeDevices(lights, sensors) {
    const now = this.now();
    const seen = new Map();
    const devs = new Map();
    const ids = new Map();
    const touch = (mac, f) => { const d = devs.get(mac) || { mac, name: null, kind: 'end', power: 'mains', battery: null, lowbattery: false, reach: null }; f(d); devs.set(mac, d); };
    for (const [id, r] of Object.entries(lights && typeof lights === 'object' ? lights : {})) {
      const mac = r && macOf(r.uniqueid);
      if (!mac) continue;
      ids.set(`lights/${id}`, mac);
      const coord = r.type === 'Configuration tool';
      touch(mac, (d) => {
        d.kind = coord ? 'coordinator' : 'router';
        d.name = d.name || clean(r.name, 48) || null;
        if (!coord && r.state && typeof r.state.reachable === 'boolean') d.reach = r.state.reachable;
      });
      const ls = parseSeen(r.lastseen);
      if (ls) seen.set(mac, Math.max(seen.get(mac) || 0, ls));
    }
    for (const [id, r] of Object.entries(sensors && typeof sensors === 'object' ? sensors : {})) {
      if (!r || isSkippedSensor(r)) continue;
      const mac = macOf(r.uniqueid);
      if (!mac) continue;
      ids.set(`sensors/${id}`, mac);
      touch(mac, (d) => {
        if (!d.name) d.name = clean(r.name, 48) || null;
        const c = r.config || {};
        if (Number.isInteger(c.battery)) { d.battery = c.battery; if (d.kind !== 'router' && d.kind !== 'coordinator') d.power = 'battery'; }
        if (r.state && r.state.lowbattery === true) d.lowbattery = true;
        if (d.kind !== 'router' && d.kind !== 'coordinator' && typeof c.reachable === 'boolean') d.reach = d.reach === true || c.reachable;
      });
      const ls = parseSeen(r.lastseen) || parseSeen(r.state && r.state.lastupdated);
      if (ls) seen.set(mac, Math.max(seen.get(mac) || 0, ls));
    }
    for (const d of devs.values()) {
      if (d.kind === 'router' || d.kind === 'coordinator') d.power = 'mains';
      if (d.kind === 'coordinator') continue;
      if (typeof d.reach === 'boolean') this._reach(d.mac, d.reach, now);
      if (seen.has(d.mac)) this.tracker.seen(d.mac, seen.get(d.mac));
      if (d.battery !== null) this.tracker.battery(d.mac, d.battery);
    }
    this.devs = devs;
    this.ids = ids;
    this.tracker.keepOnly([...devs.keys()]);
  }

  _reach(mac, reachable, at, push = true) {
    const t = this.tracker.reach(mac, reachable, at);
    if (t && push) this.events.push({ kind: 'reach', ieee: mac, value: t === 'up', at });
    return t;
  }

  _pollZ2m() {
    if (!this.z2m || typeof this.z2m.list !== 'function') return;
    this.socket.stop();
    const devs = new Map();
    for (const d of this.z2m.list()) {
      const mac = d.ieee;
      if (!/^([0-9a-f]{2}:){7}[0-9a-f]{2}$/.test(String(mac || ''))) continue;
      const values = d.values || {};
      const battery = Number.isFinite(values.battery) ? Math.round(values.battery) : null;
      devs.set(mac, {
        mac, name: d.name, kind: d.type === 'router' ? 'router' : 'end',
        power: /battery/i.test(String(d.power || '')) || (battery !== null && d.type !== 'router') ? 'battery' : 'mains',
        battery, lowbattery: values.battery_low === true, lqi: Number.isFinite(values.linkquality) ? values.linkquality : null,
      });
      if (typeof d.available === 'boolean') this._reach(mac, d.available, this.now());
      const seen = d.seenAt ? Date.parse(d.seenAt) : null;
      if (Number.isFinite(seen)) this.tracker.seen(mac, seen);
      if (battery !== null && battery >= 0 && battery <= 100) this.tracker.battery(mac, battery);
    }
    this.devs = devs;
    this.tracker.keepOnly([...devs.keys()]);
  }

  // ─── WebSocket von deCONZ ─────────────────────────────────────────────
  onWsEvent(m) {
    if (!m || m.e !== 'changed' || (m.r !== 'lights' && m.r !== 'sensors')) return;
    const mac = macOf(m.uniqueid) || this.ids.get(`${m.r}/${m.id}`) || null;
    if (!mac) return;
    const now = this.now();
    if (m.attr && typeof m.attr === 'object') {
      const ls = parseSeen(m.attr.lastseen);
      if (ls) this.tracker.seen(mac, ls);
    }
    const st = m.state && typeof m.state === 'object' ? m.state : null;
    const cfg = m.config && typeof m.config === 'object' ? m.config : null;
    if (m.r === 'lights' && st) {
      if (typeof st.reachable === 'boolean') this._reach(mac, st.reachable, now);
      const v = {};
      for (const k of LIGHT_KEYS) if (k in st) v[k] = st[k];
      if (Object.keys(v).length) { this.events.push({ kind: 'state', ieee: mac, value: v, at: now }); this.tracker.seen(mac, now); }
    }
    if (m.r === 'sensors') {
      if (cfg && typeof cfg.reachable === 'boolean') this._reach(mac, cfg.reachable, now);
      if (cfg && Number.isInteger(cfg.battery)) this.tracker.battery(mac, cfg.battery);
      if (st) {
        const v = {};
        for (const k of TRIGGER_KEYS) if (k in st) v[k] = st[k];
        const at = parseSeen(st.lastupdated) || now;
        this.tracker.seen(mac, Math.min(at, now));
        if (Object.keys(v).length) {
          this.events.push({ kind: 'trigger', ieee: mac, value: v, at: now });
          this._rulesSoon();
        }
      }
    }
  }

  _wsState(up) {
    if (!up) { if (this.wsEverUp) this.wsDownAt = this.now(); return; }
    if (this.wsEverUp && this.wsDownAt !== null) {
      // WebSocket war weg und ist wieder da: deCONZ ist neu gestartet (am selben Rechner reißt sonst nichts ab)
      if (this.now() - (this.zigbee.controlAt || 0) > CONTROL_QUIET_MS) this._restart('exit');
      else { this.upSince = new Date(this.now()).toISOString(); this._ownEvent(this.wsDownAt, this.now()); }
    }
    if (!this.wsEverUp && !this.upSince) this.upSince = new Date(this.now()).toISOString();
    this.wsEverUp = true;
    this.wsDownAt = null;
  }

  /** Neustart von deCONZ merken (doppelte Meldungen derselben Sache innerhalb von 2 Min. zählen einmal). */
  _restart(reason) {
    const now = this.now();
    this._ownEvent(now);
    const last = this.restarts[this.restarts.length - 1];
    if (last && now - Date.parse(last.at) < RESTART_DEDUP_MS && reason === 'exit') return;
    this.restarts.push({ at: new Date(now).toISOString(), reason });
    this.restarts = this.restarts.filter((r) => now - Date.parse(r.at) < 7 * DAY).slice(-100);
    if (reason !== 'rf_lost') this.upSince = new Date(now).toISOString();
    logger.info({ reason }, 'radio: deCONZ restart noted');
    this._save();
  }

  /** Alle 5 s: Zustandsdatei des Wächters (deconz.state) – Absturz von deCONZ, Container neu gestartet. */
  watchService() {
    if (!this._deconz()) return;
    const w = this.zigbee.watcher();
    if (!w) return;
    const prev = this.watch;
    if (w.state === 'exit' && prev.state !== 'exit' && prev.state !== null) this._restart('exit');
    if (prev.alive === true && !w.alive) this.watch.down = true;
    if (w.alive && this.watch.down && w.state === 'running') { this.watch.down = false; this._restart('exit'); }
    this.watch.state = w.state;
    this.watch.alive = w.alive;
  }

  // ─── Regeln von deCONZ ────────────────────────────────────────────────
  _rulesSoon() {
    if (this.rulesTimer || typeof this.client.rules !== 'function') return;
    const wait = Math.max(RULES_DEBOUNCE_MS, this.rulesAt + RULES_DEBOUNCE_MS - this.now());
    this.rulesTimer = setTimeout(() => { this.rulesTimer = null; this._pollRules().catch(() => {}); }, wait);
    if (this.rulesTimer.unref) this.rulesTimer.unref();
  }

  async _pollRules() {
    if (typeof this.client.rules !== 'function' || !this.zigbee.key || !this.zigbee.reachable) return;
    this.rulesAt = this.now();
    let raw;
    try { raw = await this.client.rules(this.zigbee.key); } catch { return; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const next = new Map();
    for (const [id, r] of Object.entries(raw).slice(0, 512)) {
      if (!/^[0-9]{1,6}$/.test(id) || !r || typeof r !== 'object') continue;
      const count = Number.isInteger(r.timestriggered) ? r.timestriggered : 0;
      const lt = parseSeen(r.lasttriggered);
      const rule = { id, name: clean(r.name, 48) || null, lastTriggered: lt ? new Date(lt).toISOString() : null, count, status: r.status === 'disabled' ? 'disabled' : 'enabled' };
      const before = this.rules.get(id);
      if (this.rulesKnown && (before ? count > before.count : count > 0)) {
        this.events.push({ kind: 'rule', rule: id, value: { name: rule.name || '', count }, at: lt && lt <= this.now() ? lt : this.now() });
      }
      next.set(id, rule);
    }
    this.rules = next;
    this.rulesKnown = true;
  }

  // ─── Funkmodul getrennt → neu verbinden ───────────────────────────────
  _rfTrack() {
    const info = this.zigbee.info;
    if (!info) return;
    const now = this.now();
    if (info.rfconnected === false) {
      if (this.rfDownSince === null) {
        this.rfDownSince = now;
        if (this.rfLostAt === null) this.rfLostAt = now;
        this.rfSince = new Date(now).toISOString();
        this._restart('rf_lost');
      }
      if (now - this.rfDownSince < RF_RECONNECT_MS) return;
      this.reconnects = this.reconnects.filter((t) => now - t < DAY);
      if (this.reconnects.length >= RECONNECT_MAX) {
        if (!this.reconnectLimitLogged) logger.warn('radio: deCONZ radio still disconnected, no more automatic restarts today');
        this.reconnectLimitLogged = true;
        return;
      }
      if (this.firmware.active() || this.channel.busy() || (this.touchlink && this.touchlink.state !== 'idle')) return;
      if (this.zigbee.restart()) {
        this.reconnects.push(now);
        this.rfDownSince = now;          // erneut 2 Min. warten
        this._restart('auto_reconnect');
      }
      return;
    }
    if (this.rfLostAt !== null) { this._ownEvent(this.rfLostAt, now); this.rfLostAt = null; }
    if (this.rfDownSince !== null || this.rfSince === null) {
      this.rfDownSince = null;
      this.rfSince = new Date(now).toISOString();
      this.reconnectLimitLogged = false;
    }
  }

  // ─── eigene Ereignisse des Gateways ───────────────────────────────────
  /** Eigenes Ereignis von `start` bis `end` (ms) merken: Ausfälle, die darin ±2 Min. beginnen, zählen nicht. */
  _ownEvent(start, end = start) {
    if (!Number.isFinite(start)) return;
    const now = this.now();
    this.own.push([start, Number.isFinite(end) && end >= start ? end : start]);
    this.own = this.own.filter((o) => now - o[1] < 7 * DAY).slice(-MAX_OWN);
  }

  /** Beginnt um `ms` gerade ein eigenes Ereignis des Gateways (WLAN-Scan, Sicherung, deCONZ-Neustart, Funkmodul getrennt)? */
  _isOwn(ms) {
    if (this.rfLostAt !== null && ms >= this.rfLostAt - OWN_MARGIN_MS) return true;
    if (this.wifiRunning && this.wifiStarted && ms >= this.wifiStarted - OWN_MARGIN_MS) return true;
    if (this.backupRunning && this.backupStarted && ms >= this.backupStarted - OWN_MARGIN_MS) return true;
    return this.own.some((o) => ms >= o[0] - OWN_MARGIN_MS && ms <= o[1] + OWN_MARGIN_MS);
  }

  /** Eine Arbeit (Promise) als eigenes Ereignis merken, von ihrem Beginn bis zu ihrem Ende. */
  async _ownWhile(fn) {
    const start = this.now();
    try { return await fn(); } finally { this._ownEvent(start, this.now()); }
  }

  // ─── Pi ───────────────────────────────────────────────────────────────
  _sampleUndervoltage() {
    const uv = host.undervoltage(this.sysRoot);
    this.uvAvailable = !!uv;
    if (!uv) return;
    const now = this.now();
    if (uv.now && !this.uvNow) this.uv.push(now);
    this.uv = this.uv.filter((t) => now - t < 7 * DAY).slice(-200);
    this.uvNow = uv.now;
    this.uvSinceBoot = uv.sinceBoot === true;
  }

  _hostInfo() {
    const uv = host.undervoltage(this.sysRoot);
    const fw = this.firmware && typeof this.firmware.offer === 'function' && this._deconz() ? this.firmware.offer() : null;
    let wifiUsed = null;
    try { wifiUsed = this.lanWifi ? this.lanWifi() : null; } catch { wifiUsed = null; }
    const info = this._deconz() ? this.zigbee.info : null;
    return {
      usb3: host.usb3Devices(this.sysRoot),
      undervoltage: uv ? { now: uv.now, count: Math.max(this.uv.length, uv.sinceBoot ? 1 : 0), source: uv.source } : null,
      wifiUsed,
      bluetooth: this.ble() ? 'passive' : 'off',
      rfConnected: info ? info.rfconnected !== false : null,
      rfSince: this._deconz() ? this.rfSince : null,
      firmware: fw ? fw.installed : (this.z2m && this.z2m.info ? this.z2m.info.firmware || null : null),
      firmwareCurrent: fw && fw.installed && fw.latest ? !fw.available : null,
      backupRestored: null,
      backups: this._deconz() && this.firmware && typeof this.firmware.backups === 'function' ? this.firmware.backups().slice(0, 3).map((b) => ({ id: b.id, at: b.at })) : [],
    };
  }

  /** Wann der nächste WLAN-Scan fällig ist (ms): etwa 6 h nach dem letzten, je Lauf ±60 Min. Zufallsversatz. */
  _wifiDue() {
    if (!this.wifiTried) return 0;
    if (!this.wifiNext) this._planWifi();
    return this.wifiNext;
  }

  _planWifi() {
    const r = Number(this.random());
    const jitter = Number.isFinite(r) ? Math.round((Math.min(Math.max(r, 0), 1) * 2 - 1) * WIFI_JITTER_MS) : 0;
    this.wifiNext = this.wifiTried + WIFI_MS + jitter;
  }

  /** WLAN der Umgebung messen (etwa alle 6 h, auf Knopfdruck höchstens 1-mal pro Minute). → wifi oder { error } */
  async scanWifi(force = false) {
    if (this.wifiRunning) return this.wifiRunning;
    if (!force && this.wifi && this.now() < this._wifiDue()) return this._wifiOut();
    if (force && this.now() - this.wifiTried < WIFI_MIN_GAP_MS) return this.wifi ? this._wifiOut() : { error: 'no_wifi', reason: 'too_soon' };
    this.wifiTried = this.now();
    this._planWifi();
    this.wifiStarted = this.now();
    this.wifiRunning = (async () => {
      let r;
      // der Scan stört das 2,4-GHz-Band am Funkmodul: Ausfälle in dieser Zeit (±2 Min.) zählen nicht
      try { r = await this._ownWhile(() => this.scanWifiFn({ sysRoot: this.sysRoot, now: this.now })); } catch { r = { error: 'no_wifi', reason: 'scan_failed' }; }
      if (r && !r.error) {
        const nets = (r.raw || r.networks || []).map((n) => ({ ch: n.ch, width: n.width, signal: n.signal, ...(n.sec ? { sec: n.sec } : {}) }));
        this.wifi = { at: r.at, iface: r.iface, source: r.source || null, own: r.own || null, perChannel: r.perChannel || [], networks: nets };
        return this._wifiOut();
      }
      this.wifiError = r && r.reason ? r.reason : 'scan_failed';
      return { error: 'no_wifi', reason: this.wifiError };
    })();
    try { return await this.wifiRunning; } finally { this.wifiRunning = null; }
  }

  _wifiOut() {
    const w = this.wifi;
    if (!w) return null;
    return { at: w.at, iface: w.iface, source: w.source, own: w.own ? { ...w.own } : null, perChannel: w.perChannel.map((x) => ({ ...x })), networks: w.networks.map(({ ch, width, signal }) => ({ ch, width, signal })) };
  }

  // ─── Sicherung einmal pro Woche ───────────────────────────────────────
  _weeklyBackup() {
    if (!this._deconz() || !this.firmware || typeof this.firmware.snapshot !== 'function' || this.backupRunning) return;
    if (this.firmware.active() || this.channel.busy() || this.firmware.backupReason()) return;
    const newest = this.firmware.backups()[0];
    if (newest && this.now() - Date.parse(newest.at) < BACKUP_EVERY_MS) return;
    if (this.now() - this.lastBackupTry < BACKUP_RETRY_MS) return;
    this.lastBackupTry = this.now();
    this.backupRunning = true;
    this.backupStarted = this.now();
    this._ownWhile(() => this.firmware.snapshot()).then(() => logger.info('radio: weekly zigbee backup done'),
      (e) => logger.warn({ code: e.code }, 'radio: weekly zigbee backup failed')).finally(() => { this.backupRunning = false; });
  }

  // ─── Kanal ────────────────────────────────────────────────────────────
  _channelLock() {
    if (!this._deconz()) return 'not_deconz';
    if (this.firmware.active()) return 'firmware_update';
    if (this.firmware.snapping || this.backupRunning || (this.touchlink && this.touchlink.state !== 'idle')) return 'busy';
    const why = this.firmware.backupReason();
    return why === 'not_running' || why === 'service_outdated' ? why : (why ? 'service_outdated' : null);
  }

  _currentChannel() {
    if (this._deconz()) return this.zigbee.info ? this.zigbee.info.channel : null;
    return this.z2m && this.z2m.info ? this.z2m.info.channel : null;
  }

  channelPlan() {
    return planChannel({ current: this._currentChannel(), networks: this.wifi ? this.wifi.networks : null });
  }

  async channelChange(body) { return this.channel.start(body || {}); }
  channelStatus() { return this.channel.status(); }
  channelCancel() { return this.channel.cancel(); }

  // ─── Ereignisse ───────────────────────────────────────────────────────
  eventsQuery(q) { return this.events.query(q || {}); }
  /** Befehl, den das Gateway selbst geschickt hat (zigbee2mqtt „set“), in die Zeitleiste. */
  noteCommand(mac, value) { this.events.push({ kind: 'cmd', ieee: mac, value }); }

  // ─── zigbee2mqtt-Netzwerkkarte ────────────────────────────────────────
  /** → { outcome: 'accepted' } | { outcome: 'not_z2m' | 'not_running' | 'busy' } | { outcome: 'too_soon', retryAfter } */
  netmap() {
    if (this._deconz()) return { outcome: 'not_z2m' };
    if (!this.z2m || !this.z2m.running || !this.z2m.running()) return { outcome: 'not_running' };
    if (this.netmapState.state === 'running') return { outcome: 'busy' };
    const wait = this.netmapAt + NETMAP_EVERY_MS - this.now();
    if (this.netmapAt && wait > 0) return { outcome: 'too_soon', retryAfter: Math.ceil(wait / 1000) };
    this.netmapAt = this.now();
    this.netmapState = { ...this.netmapState, state: 'running', error: null };
    this.netmapRunning = this.z2m.request('networkmap', { type: 'raw', routes: true }, NETMAP_TIMEOUT_MS).then((j) => {
      if (!j || j.status !== 'ok') throw Object.assign(new Error('networkmap'), { code: 'z2m_error' });
      const map = parseNetmap(j.data && j.data.value);
      this.netmapState = { state: 'done', at: new Date(this.now()).toISOString(), nodes: map.nodes, links: map.links, error: null };
    }).catch((e) => {
      this.netmapState = { ...this.netmapState, state: 'failed', error: { code: e.code === 'timeout' ? 'timeout' : 'failed' } };
    });
    return { outcome: 'accepted' };
  }

  netmapResult() {
    const s = this.netmapState;
    return { state: s.state, at: s.at, nodes: s.nodes.map((n) => ({ ...n })), links: s.links.map((l) => ({ ...l })), error: s.error };
  }

  _parentOf(mac) {
    const l = this.netmapState.links.find((x) => x.source === mac && x.relationship === 1);
    return l ? l.target : null;
  }

  // ─── Auswertung ───────────────────────────────────────────────────────
  _deviceRows() {
    const rows = [];
    const deconz = this._deconz();
    // Ausfälle, die mit einem eigenen Ereignis des Gateways beginnen, zählen nicht
    const ignore = (ms) => this._isOwn(ms);
    for (const d of this.devs.values()) {
      const t = this.tracker;
      rows.push({
        mac: d.mac, name: d.name, kind: d.kind, power: d.power,
        lastSeen: t.lastSeen(d.mac), reachable: d.kind === 'coordinator' ? true : t.reachable(d.mac),
        flaps24h: t.flaps(d.mac, DAY, ignore), short24h: t.shortDrops(d.mac, DAY, ignore),
        battery: d.battery !== null && d.battery !== undefined ? d.battery : t.batteryOf(d.mac),
        lqi: deconz ? null : (d.lqi ?? null), parent: deconz ? null : this._parentOf(d.mac),
        interval: t.interval(d.mac), history: t.history(d.mac, ignore), outages: t.outages(d.mac, ignore),
      });
    }
    return rows;
  }

  /** Note und Befunde neu rechnen (alle 15 Min. und auf Knopfdruck). */
  evaluate() {
    const now = this.now();
    this.lastEval = now;
    const rows = this._deviceRows();
    const hostInfo = this._hostInfo();
    const plan = this.channelPlan();
    const restarts7d = this.restarts.filter((r) => now - Date.parse(r.at) < 7 * DAY && r.reason !== 'rf_lost');
    const job = this.channel.status();
    const running = this._zigbeeOn();
    const r = running ? evaluate({
      now, devices: rows, usb3: hostInfo.usb3, undervoltage: hostInfo.undervoltage,
      channel: { current: plan.current, best: plan.best }, networks: this.wifi ? this.wifi.networks : null,
      restarts7d: restarts7d.length, rf: { connected: hostInfo.rfConnected, downMinutes: this.rfDownSince !== null ? Math.floor((now - this.rfDownSince) / MIN) : 0 },
      job,
    }) : { score: null, worst: null, findings: [], devices: new Map() };
    const last = this.restarts[this.restarts.length - 1] || null;
    this.last = {
      at: new Date(now).toISOString(),
      stack: this._deconz() ? 'deconz' : 'zigbee2mqtt',
      running,
      score: r.score,
      findings: r.findings,
      devices: rows.map(({ outages, lastSeen, ...d }) => { // eslint-disable-line no-unused-vars
        const s = r.devices.get(d.mac) || { state: d.reachable === false ? 'warn' : 'ok', reasons: d.reachable === false ? ['unreachable'] : [] };
        return { ...d, lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null, state: s.state, reasons: s.reasons };
      }),
      host: hostInfo,
      channel: { current: plan.current, best: plan.best, allowed: [...ALLOWED] },
      wifi: this._wifiOut(),
      wifiError: this.wifi ? null : (this.wifiError || null),
      restarts: { count7d: restarts7d.length, last: last ? last.at : null, lastReason: last ? last.reason : null, upSince: this.upSince },
      rules: [...this.rules.values()].slice(0, MAX_RULES),
      channelJob: job,
    };
    return this.last;
  }

  /** POST /api/radio/zigbee/diag { refresh? } */
  async diag({ refresh = false } = {}) {
    if (refresh) {
      if (!this.wifi && this.now() - this.wifiTried >= WIFI_MIN_GAP_MS) await this.scanWifi(true).catch(() => null);
      return this.evaluate();
    }
    return this.last && this.now() - this.lastEval < EVAL_MS ? this.last : this.evaluate();
  }

  /** features.radio.zigbee.diag (klein). */
  telemetry() {
    const l = this.last;
    if (!l) return null;
    return { score: l.score, findings: l.findings.length, worst: l.findings.length ? l.findings[0].severity : null, at: l.at };
  }

  // ─── Sichern ──────────────────────────────────────────────────────────
  _save() {
    if (!this.stateDir) return;
    this.lastSave = this.now();
    const j = {
      v: 1, tracker: this.tracker.toJSON(), restarts: this.restarts, reconnects: this.reconnects, uv: this.uv,
      upSince: this.upSince, wifi: this.wifi, wifiTried: this.wifiTried, wifiNext: this.wifiNext, lastBackupTry: this.lastBackupTry, netmapAt: this.netmapAt,
      own: this.own, rfLostAt: this.rfLostAt,
    };
    try {
      const file = path.join(this.stateDir, STATE_FILE);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(j) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { logger.debug({ err: e.message }, 'radio: diag state not saved'); }
  }

  _load() {
    if (!this.stateDir) return;
    let j;
    try {
      const file = path.join(this.stateDir, STATE_FILE);
      if (fs.statSync(file).size > 4 * 1024 * 1024) return;
      j = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return; }
    if (!j || j.v !== 1) return;
    this.tracker.load(j.tracker);
    const isoList = (a) => (Array.isArray(a) ? a.filter((r) => r && typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) && ['exit', 'rf_lost', 'auto_reconnect'].includes(r.reason)).slice(-100) : []);
    const nums = (a) => (Array.isArray(a) ? a.filter((x) => Number.isFinite(x)).slice(-200) : []);
    this.restarts = isoList(j.restarts);
    this.reconnects = nums(j.reconnects);
    this.uv = nums(j.uv);
    this.upSince = typeof j.upSince === 'string' && Number.isFinite(Date.parse(j.upSince)) ? j.upSince : null;
    if (j.wifi && typeof j.wifi === 'object' && Array.isArray(j.wifi.networks) && Array.isArray(j.wifi.perChannel)) {
      this.wifi = {
        at: String(j.wifi.at || ''), iface: typeof j.wifi.iface === 'string' ? j.wifi.iface.slice(0, 15) : null, source: j.wifi.source || null,
        own: j.wifi.own && typeof j.wifi.own === 'object' ? { band: j.wifi.own.band || null, channel: Number.isInteger(j.wifi.own.channel) ? j.wifi.own.channel : null } : null,
        perChannel: j.wifi.perChannel.filter((x) => x && Number.isInteger(x.ch)).slice(0, 14),
        networks: j.wifi.networks.filter((n) => n && Number.isInteger(n.ch) && Number.isFinite(n.signal)).slice(0, 60)
          .map((n) => ({ ch: n.ch, width: n.width === 40 ? 40 : 20, signal: n.signal, ...(n.sec === 'above' || n.sec === 'below' ? { sec: n.sec } : {}) })),
      };
    }
    if (Number.isFinite(j.wifiTried)) this.wifiTried = j.wifiTried;
    if (Number.isFinite(j.wifiNext)) this.wifiNext = j.wifiNext;
    this.own = Array.isArray(j.own) ? j.own.filter((o) => Array.isArray(o) && o.length === 2 && Number.isFinite(o[0]) && Number.isFinite(o[1]) && o[1] >= o[0]).slice(-MAX_OWN).map((o) => [o[0], o[1]]) : [];
    if (Number.isFinite(j.rfLostAt)) this.rfLostAt = j.rfLostAt;
    if (Number.isFinite(j.lastBackupTry)) this.lastBackupTry = j.lastBackupTry;
    if (Number.isFinite(j.netmapAt)) this.netmapAt = j.netmapAt;
  }
}

/** Antwort von zigbee2mqtt (networkmap raw) → { nodes: [{ ieee, name, kind }], links: [{ source, target, lqi, relationship, depth }] } */
function parseNetmap(v) {
  const nodes = [];
  const links = [];
  const kindOf = (t) => (t === 'Coordinator' ? 'coordinator' : t === 'Router' ? 'router' : 'end');
  for (const n of v && Array.isArray(v.nodes) ? v.nodes.slice(0, MAX_NODES) : []) {
    const mac = n && macOfIeee(n.ieeeAddr);
    if (!mac) continue;
    nodes.push({ ieee: mac, name: clean(n.friendlyName, 64) || null, kind: kindOf(n.type) });
  }
  for (const l of v && Array.isArray(v.links) ? v.links.slice(0, MAX_LINKS) : []) {
    const s = l && l.source && macOfIeee(l.source.ieeeAddr);
    const t = l && l.target && macOfIeee(l.target.ieeeAddr);
    if (!s || !t) continue;
    const lqi = Number.isFinite(l.linkquality) ? l.linkquality : (Number.isFinite(l.lqi) ? l.lqi : null);
    links.push({ source: s, target: t, lqi: lqi === null ? null : Math.max(0, Math.min(255, Math.round(lqi))),
      relationship: Number.isInteger(l.relationship) ? l.relationship : null, depth: Number.isInteger(l.depth) ? l.depth : null });
  }
  return { nodes, links };
}

module.exports = { RadioDiag, parseNetmap, parseSeen, STATE_FILE, RF_RECONNECT_MS, RECONNECT_MAX, NETMAP_EVERY_MS, WIFI_MS, WIFI_JITTER_MS, OWN_MARGIN_MS, EVAL_MS };
