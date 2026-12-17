'use strict';

// Geführter Zigbee-Kanalwechsel mit deCONZ (docs/radio.md „Zigbee-Diagnose“ › „Kanalwechsel“,
// Capability radio-channel). Nie automatisch – nur auf Knopfdruck in GateControl, jetzt oder
// nachts um 03:00 (Ortszeit des Gateways). Der Auftrag läuft auf dem Gateway:
//
//   backup    Sicherung des Zigbee-Netzes (wie vor dem Firmware-Update, firmware.js) – ohne keine Änderung
//   announce  PUT /config { zigbeechannel } – deCONZ sagt den Wechsel den Routern an (Mgmt_NWK_Update_req)
//   switch    warten, bis deCONZ den neuen Kanal meldet (höchstens 5 Min.)
//   verify    Funkmodul wieder verbunden (höchstens 3 Min.)
//   checking  Nachkontrolle 24 h: welche Geräte haben sich seit dem Wechsel gemeldet (followed),
//             welche nicht (missing); nach 30 Min. ein Zwischenstand (report30) für die Mitteilung
//
// Batteriegeräte bekommen die Ansage nicht und suchen den Kanal selbst – manche müssen neu
// gekoppelt werden. Rückweg = derselbe Wechsel in die andere Richtung.
// Die Hausalarm-Sperre prüft der Server, bevor er den Auftrag schickt.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ALLOWED } = require('./channel');
const logger = require('../../logger');

const JOB_FILE = 'radio-channel.json';
const NIGHT_HOUR = 3;
const SWITCH_MAX_MS = 5 * 60_000;
const VERIFY_MAX_MS = 3 * 60_000;
const POLL_MS = 5_000;
const REPORT_MS = 30 * 60_000;
const CHECK_MS = 24 * 3600_000;
const MAX_DEVICES = 256;
const realSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

/** Nächstes 03:00 Ortszeit nach `ms`. */
function nextNight(ms) {
  const d = new Date(ms);
  d.setHours(NIGHT_HOUR, 0, 0, 0);
  if (d.getTime() <= ms) { d.setDate(d.getDate() + 1); d.setHours(NIGHT_HOUR, 0, 0, 0); }
  return d.getTime();
}

const fail = (code) => Object.assign(new Error(code), { code });

class ChannelJob {
  /**
   * @param {object} o
   * @param {object} o.zigbee     Zigbee (deCONZ) aus zigbee.js – key, info, reachable, devices
   * @param {object} o.client     deCONZ-REST-Client (config, setChannel)
   * @param {(tag: string) => Promise<string>} o.backup  Sicherung anlegen → Kennung (firmware.js)
   * @param {() => string|null} o.locked  warum gerade nicht (firmware_update | busy | not_deconz | service_outdated) oder null
   * @param {(mac: string) => number|null} o.lastSeen  zuletzt gesehen (ms) je Gerät
   */
  constructor({ zigbee, client, backup, locked = () => null, lastSeen = () => null, stateDir = null, now = Date.now, sleep = realSleep }) {
    Object.assign(this, { zigbee, client, backup, locked, lastSeen, stateDir, now, sleep });
    this.job = this._load();
    this.running = null;
  }

  active() { return !!(this.job && (this.job.state === 'running' || this.job.state === 'scheduled')); }
  /** Läuft gerade ein Schritt, der deCONZ verändert (nicht die Nachkontrolle)? */
  busy() { return !!(this.job && this.job.state === 'running'); }

  /**
   * Wechsel planen. → { outcome: 'accepted', job } | { outcome: same | not_running | busy | firmware_update | not_deconz | service_outdated | invalid }
   */
  async start({ channel, at = 'now' } = {}) {
    if (!ALLOWED.includes(channel) || !['now', 'night'].includes(at)) return { outcome: 'invalid' };
    if (this.busy() || (this.job && this.job.state === 'scheduled')) return { outcome: 'busy' };
    const why = this.locked();
    if (why) return { outcome: why };
    if (!this.zigbee.reachable || !this.zigbee.info) return { outcome: 'not_running' };
    const from = this.zigbee.info.channel;
    if (from === channel) return { outcome: 'same' };
    const devices = [...this.zigbee.devices.keys()].slice(0, MAX_DEVICES);
    const startAt = at === 'night' ? nextNight(this.now()) : this.now();
    this.job = {
      id: crypto.randomBytes(6).toString('hex'),
      state: at === 'night' ? 'scheduled' : 'running', step: 'backup',
      at: new Date(startAt).toISOString(), from, to: channel, backup: null,
      startedAt: null, switchedAt: null, finishedAt: null, devices, followed: [], missing: [], report30: null, error: null,
    };
    this._save();
    logger.info({ from, to: channel, at }, 'radio: zigbee channel change planned');
    if (at === 'now') this.running = this._run();
    return { outcome: 'accepted', job: this.status() };
  }

  /** Geplanten Wechsel absagen → 'accepted' | 'not_scheduled'. */
  cancel() {
    if (!this.job || this.job.state !== 'scheduled') return 'not_scheduled';
    this.job.state = 'failed';
    this.job.error = { code: 'cancelled' };
    this.job.finishedAt = new Date(this.now()).toISOString();
    this._save();
    logger.info('radio: planned zigbee channel change cancelled');
    return 'accepted';
  }

  /** Nach dem Start des Gateways: Auftrag fortsetzen (vor der Ansage → abgebrochen, danach weiter prüfen). */
  resume() {
    const j = this.job;
    if (!j || j.state !== 'running' || this.running) return false;
    if (j.step === 'backup' || j.step === 'announce') { this._fail('interrupted'); return true; }
    logger.info({ step: j.step }, 'radio: zigbee channel change resumed after a restart');
    this.running = this._run();
    return true;
  }

  /** Alle 60 s (diag.js): geplanten Wechsel starten, Nachkontrolle fortschreiben. */
  tick() {
    const j = this.job;
    if (!j) return;
    if (j.state === 'scheduled' && this.now() >= Date.parse(j.at)) {
      const why = this.locked();
      if (why || !this.zigbee.reachable) { this._fail(why || 'not_running'); return; }
      j.state = 'running';
      j.step = 'backup';
      this._save();
      this.running = this._run();
      return;
    }
    if (j.state === 'checking') this._check();
  }

  async _run() {
    const j = this.job;
    try {
      if (!j.startedAt) { j.startedAt = new Date(this.now()).toISOString(); this._save(); }
      if (j.step === 'backup') {
        try { j.backup = await this.backup('channel'); } catch (e) { throw fail('backup_failed'); }
        this._step('announce');
      }
      if (j.step === 'announce') {
        const before = (this.zigbee.info && this.zigbee.info.channel) || j.from;
        if (before !== j.from) throw fail('channel_changed');
        try { await this.client.setChannel(this.zigbee.key, j.to); } catch (e) { throw fail(e.code === 'unreachable' ? 'not_running' : 'announce_failed'); }
        j.switchedAt = new Date(this.now()).toISOString();
        this._step('switch');
        logger.info({ from: j.from, to: j.to }, 'radio: zigbee channel change announced');
      }
      if (j.step === 'switch') {
        await this._waitFor((cfg) => cfg.zigbeechannel === j.to, SWITCH_MAX_MS, 'not_switched');
        this._step('verify');
      }
      if (j.step === 'verify') {
        await this._waitFor((cfg) => cfg.zigbeechannel === j.to && cfg.rfconnected !== false, VERIFY_MAX_MS, 'rf_not_back');
        j.state = 'checking';
        this._save();
        logger.info({ channel: j.to }, 'radio: zigbee runs on the new channel, follow-up check for 24 h');
        this._check();
      }
    } catch (e) {
      this._fail(e.code || 'failed');
    } finally {
      this.running = null;
    }
  }

  async _waitFor(ok, maxMs, code) {
    const end = this.now() + maxMs;
    for (;;) {
      try {
        const cfg = await this.client.config(this.zigbee.key);
        if (cfg && ok(cfg)) {
          if (this.zigbee.info) this.zigbee.info.channel = cfg.zigbeechannel;
          return;
        }
      } catch { /* deCONZ startet das Netz gerade neu */ }
      if (this.now() >= end) throw fail(code);
      await this.sleep(POLL_MS);
    }
  }

  /** Nachkontrolle: wer hat sich seit dem Wechsel gemeldet? */
  _check() {
    const j = this.job;
    const since = Date.parse(j.switchedAt || j.startedAt || j.at);
    const followed = []; const missing = [];
    for (const mac of j.devices) {
      const seen = this.lastSeen(mac);
      (Number.isFinite(seen) && seen > since ? followed : missing).push(mac);
    }
    j.followed = followed;
    j.missing = missing;
    const age = this.now() - since;
    if (!j.report30 && age >= REPORT_MS) j.report30 = { at: new Date(this.now()).toISOString(), missing: missing.slice() };
    if (age >= CHECK_MS || !missing.length && age >= REPORT_MS) {
      j.state = 'done';
      j.finishedAt = new Date(this.now()).toISOString();
      logger.info({ channel: j.to, missing: missing.length }, 'radio: zigbee channel change finished');
    }
    this._save();
  }

  _step(step) { this.job.step = step; this._save(); }

  _fail(code) {
    const j = this.job;
    j.state = 'failed';
    j.error = { code };
    j.finishedAt = new Date(this.now()).toISOString();
    this._save();
    logger.warn({ code, step: j.step, from: j.from, to: j.to }, 'radio: zigbee channel change failed');
  }

  /** Für GateControl: { id, state, step, at, from, to, backup, startedAt, finishedAt, followed, missing, report30, error } | null */
  status() {
    const j = this.job;
    if (!j) return null;
    const { devices, switchedAt, ...rest } = j; // eslint-disable-line no-unused-vars
    return { ...rest, switchedAt, followed: j.followed.slice(), missing: j.missing.slice(), report30: j.report30 ? { ...j.report30, missing: j.report30.missing.slice() } : null, error: j.error ? { ...j.error } : null };
  }

  _load() {
    if (!this.stateDir) return null;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(this.stateDir, JOB_FILE), 'utf8'));
      if (!j || typeof j !== 'object' || !/^[0-9a-f]{12}$/.test(j.id) || !ALLOWED.includes(j.to)) return null;
      for (const k of ['devices', 'followed', 'missing']) if (!Array.isArray(j[k])) j[k] = [];
      return j;
    } catch { return null; }
  }

  _save() {
    if (!this.stateDir || !this.job) return;
    try {
      const file = path.join(this.stateDir, JOB_FILE);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.job) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { logger.warn({ err: e.message }, 'radio: channel job not saved'); }
  }
}

module.exports = { ChannelJob, nextNight, JOB_FILE, SWITCH_MAX_MS, VERIFY_MAX_MS, REPORT_MS, CHECK_MS };
