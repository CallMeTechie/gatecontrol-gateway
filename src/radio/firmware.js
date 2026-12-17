'use strict';

// Firmware des deCONZ-Funkmoduls (RaspBee II, ConBee II, ConBee III) – docs/radio.md
// „Firmware des Funkmoduls“, Capability radio-firmware.
//
// Nur auf Knopfdruck (POST /api/radio/zigbee/firmware/update), nie automatisch:
// Zigbee ist dabei ≈ 2 Min. aus. Geschrieben wird nur, was in
// zigbee-firmware.json steht (Datei beim Hersteller, SHA-256 fest im Release).
// Der Auftrag läuft auf dem Gateway, der Browser muss nicht offen bleiben:
//
//   backup    deCONZ legt eine Sicherung an (POST /config/export → deCONZ.tar.gz
//             in /opt/deCONZ); der Wächter im Dienst deconz reicht sie über
//             /gc-radio durch, das Gateway legt sie unter /state/radio-backups ab
//             (0600, die letzten 3). Ohne Sicherung kein Update.
//   download  Datei vom Hersteller (nur HTTPS), Größe und SHA-256 gegen die Liste
//             (Zwischenablage /state/radio-fw, damit ein Neustart nicht neu lädt).
//   stop      Auftrag an den Wächter: /gc-radio/fwjob.env (JOB, ACTION=flash, FILE,
//   flash     SHA256). Der Wächter prüft die Prüfsumme noch einmal, hält deCONZ an
//   start     und schreibt mit GCFFlasher (aus dem gepinnten deCONZ-Image) auf genau
//             das Gerät, das deCONZ benutzt; danach startet er deCONZ wieder.
//             Zustand in /gc-radio/fwjob.state, Ausgabe in /gc-radio/fwjob.log.
//   check     deCONZ wieder erreichbar? Version = Ziel, Kanal und PAN-ID gleich,
//             wie viele Geräte sind zurück?
//
// Schlägt das Schreiben fehl, läuft deCONZ mit der alten Firmware weiter (der
// Bootloader bleibt aktiv, wenn keine gültige Firmware drauf ist – GCFFlasher
// findet ihn beim zweiten Versuch). Ein zweiter Versuch folgt von selbst; beim
// RaspBee II im Pi-Image vorher ein Reset über GPIO17 durch den Host
// (gateway-state/raspbee-reset → gatecontrol-raspbee-reset, nur dieser Pin, nur
// auf Anfrage). Antwortet das Modul danach nicht: Fehler module_not_responding
// mit Rettungshinweis.
//
// Neustart des Gateways mitten im Auftrag: /state/radio-firmware.json hält den
// Stand. Vor dem Schreiben → „interrupted“ (nichts verändert); ab dem Schreiben
// prüft das Gateway nach dem Start, welche Version läuft, und schreibt bei Bedarf
// noch einmal (höchstens 2 Versuche).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fetchList } = require('../dnsfilter-core/lists');
const LIST = require('./zigbee-firmware.json');
const logger = require('../logger');

const JOB_FILE = 'radio-firmware.json';
const BACKUP_DIR = 'radio-backups';
const FW_DIR = 'radio-fw';
const RESET_FLAG = 'raspbee-reset';
const MAX_BACKUPS = 3;
const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
const MAX_FW_BYTES = 1024 * 1024;
const CHECK_EVERY_MS = 24 * 3600_000;
const WATCH_MS = 60_000;               // Wächter antwortet (Sicherung)
const FLASH_START_MS = 60_000;         // Wächter beginnt mit dem Schreiben
const FLASH_MAX_MS = 12 * 60_000;      // GCFFlasher (der Wächter bricht nach 10 Min. ab)
const BACK_MAX_MS = 5 * 60_000;        // deCONZ wieder da
const DEVICES_WAIT_MS = 2 * 60_000;    // Geräte melden sich zurück
const RESET_WAIT_MS = 30_000;
const POLL_MS = 2_000;
const MAX_ATTEMPTS = 2;
const ALIVE_S = 60;
const FIRMWARE_HOST = 'deconz.dresden-elektronik.de';
const FIRMWARE_PATH = '/deconz-firmware/';
const VERSION_RE = /^0x[0-9a-f]{8}$/;
const FILE_RE = /^deCONZ_[A-Za-z]{4,12}_0x[0-9a-f]{8}\.bin\.GCF$/;
const REQ_RE = /^[0-9a-f]{12}$/;
const JOBSTATE_RE = /^([0-9a-f]{12}) (backup_ok|backup_failed|flashing|flash_done|invalid) ([A-Za-z0-9_-]{1,16}) ([0-9]{1,12})\s*$/;
const STEPS = ['backup', 'download', 'stop', 'flash', 'start', 'check'];

// Module, deren Firmware das Gateway schreibt: Plattform-Byte der Version (Bits 8..15) und Gerät
const MODULES = Object.freeze({
  'RaspBee II': { platform: 0x07, tty: /^ttyAMA[0-9]{1,3}$/ },
  'ConBee II': { platform: 0x07, tty: /^ttyACM[0-9]{1,3}$/ },
  'ConBee III': { platform: 0x09, tty: /^ttyUSB[0-9]{1,3}$/ },
});

// Hinweis je Fehler (der Server macht daraus Text)
const HINTS = Object.freeze({
  backup_failed: 'retry_later', download_failed: 'retry_later', checksum_mismatch: 'retry_later',
  interrupted: 'retry_later', service_stopped: 'retry_later', timeout: 'old_firmware_running',
  flash_failed: 'old_firmware_running', module_not_responding: 'power_cycle_then_retry',
  network_changed: 'restore_backup', version_mismatch: 'old_firmware_running',
});

const realSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
const fail = (code, message) => Object.assign(new Error(message || code), { code });

function versionNum(v) { return typeof v === 'string' && VERSION_RE.test(v.toLowerCase()) ? parseInt(v.slice(2), 16) : null; }
function platformOf(v) { const n = versionNum(v); return n === null ? null : (n >>> 8) & 0xff; }

/** Einträge der Liste, die alle Prüfungen bestehen (Modul bekannt, Plattform passt, nur HTTPS beim Hersteller). */
function validEntries(list = LIST) {
  const out = [];
  for (const e of (list && Array.isArray(list.firmware) ? list.firmware : [])) {
    if (!e || typeof e !== 'object') continue;
    const m = MODULES[e.module];
    const version = typeof e.version === 'string' ? e.version.toLowerCase() : '';
    if (!m || !VERSION_RE.test(version) || platformOf(version) !== m.platform) continue;
    if (typeof e.file !== 'string' || !FILE_RE.test(e.file) || !e.file.includes(version)) continue;
    if (e.url !== `https://${FIRMWARE_HOST}${FIRMWARE_PATH}${e.file}`) continue;
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) continue;
    if (!Number.isInteger(e.size) || e.size < 1024 || e.size > MAX_FW_BYTES) continue;
    out.push({ module: e.module, version, file: e.file, url: e.url, sha256: e.sha256, size: e.size });
  }
  return out;
}

/** Neueste geprüfte Firmware für ein Modul oder null. */
function latestFor(module, entries) {
  let best = null;
  for (const e of entries) if (e.module === module && (!best || versionNum(e.version) > versionNum(best.version))) best = e;
  return best;
}

/**
 * Welches Modul ist das? Name aus der Erkennung (bzw. deCONZ), Gerät und Plattform-Byte der
 * laufenden Firmware müssen zusammenpassen – sonst null (kein Update angeboten).
 */
function moduleOf({ stickModel, devicename, tty, firmware }) {
  const name = MODULES[stickModel] ? stickModel : (MODULES[devicename] ? devicename : null);
  if (!name) return null;
  if (devicename && MODULES[devicename] && devicename !== name) return null;
  const m = MODULES[name];
  if (!tty || !m.tty.test(tty)) return null;
  if (firmware && platformOf(firmware) !== m.platform) return null;
  return name;
}

function readText(file, max = 64 * 1024) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}
function writeAtomic(file, text, mode = 0o644) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}
function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

/** Letzter Fortschritt aus der GCFFlasher-Ausgabe („ 62% uploading …“) und ob er fertig ist. */
function parseFlashLog(text) {
  const t = String(text || '');
  let progress = null;
  const re = /(\d{1,3})% uploading/g;
  let m;
  while ((m = re.exec(t))) progress = Math.min(100, Number(m[1]));
  return { progress, ok: /firmware successful written/.test(t) };
}

class FirmwareUpdater {
  /**
   * @param {object} o
   * @param {object} o.zigbee   Zigbee (deCONZ) aus zigbee.js
   * @param {object} o.client   deCONZ-REST-Client
   * @param {() => object|null} [o.hostProfile]  hardware.json (Pi-Image: raspbee_reset)
   * @param {() => boolean} [o.busy]  läuft gerade Touchlink?
   */
  constructor({ zigbee, client, stateDir = null, ctlDir = '/gc-radio', now = Date.now, sleep = realSleep, download = fetchList, list = LIST,
    hostProfile = () => null, busy = () => false }) {
    Object.assign(this, { zigbee, client, stateDir, ctlDir, now, sleep, download, hostProfile, busy });
    this.entries = validEntries(list);
    this.checkedAt = 0;
    this.checkedFor = null;
    this.job = this._loadJob();
    this.running = null;         // Promise des laufenden Auftrags (Tests)
    this.progress = null;
    this.snapping = false;       // Sicherung außerhalb des Auftrags läuft (snapshot)
  }

  // ─── Angebot ──────────────────────────────────────────────────────────
  module() {
    const dev = this.zigbee.device();
    const info = this.zigbee.info || {};
    return moduleOf({ stickModel: dev ? dev.model : null, devicename: info.devicename || null, tty: dev ? dev.tty : null, firmware: info.firmware || null });
  }

  /** { module, installed, latest, entry, available } */
  offer() {
    const module = this.module();
    const installed = (this.zigbee.info && this.zigbee.info.firmware) || null;
    const entry = module ? latestFor(module, this.entries) : null;
    const available = !!(entry && installed && versionNum(entry.version) > versionNum(installed));
    return { module, installed, latest: entry ? entry.version : null, entry, available };
  }

  /** Tägliche Prüfung (und sobald sich die installierte Version ändert). */
  check(force = false) {
    const o = this.offer();
    const key = `${o.module}|${o.installed}`;
    if (!force && this.checkedFor === key && this.now() - this.checkedAt < CHECK_EVERY_MS) return o;
    if (o.installed) {
      this.checkedAt = this.now();
      this.checkedFor = key;
      if (o.available) logger.info({ module: o.module, installed: o.installed, latest: o.latest }, 'radio: zigbee firmware update available');
    }
    return o;
  }

  /** Fähigkeiten des Wächters im Dienst deconz (/gc-radio/deconz.caps): fw1 = Aufträge, flasher = GCFFlasher da. */
  watcherCaps() {
    const t = readText(path.join(this.ctlDir, 'deconz.caps'), 256) || '';
    return new Set(t.split(/\s+/).filter((w) => /^[a-z0-9]{1,16}$/.test(w)));
  }

  /** Warum jetzt kein Update geht (null = es geht). */
  reason() {
    const caps = this.watcherCaps();
    const svc = this.zigbee.service();
    if (svc !== 'managed') return svc === 'absent' ? 'not_running' : 'service_outdated';
    if (!caps.has('fw1')) return 'service_outdated';
    if (!caps.has('flasher')) return 'no_flasher';
    if (!this.module()) return 'unknown_module';
    if (!this.zigbee.reachable) return 'not_running';
    if (this.zigbee.keyState === 'needed' && !this.zigbee.key) return 'key_needed';
    return null;
  }

  active() { return !!(this.job && this.job.state === 'running'); }

  // ─── Auftrag ──────────────────────────────────────────────────────────
  /**
   * „Jetzt aktualisieren“ für genau diese Version.
   * → 'accepted' | 'busy' | 'no_update' | 'not_running' | 'key_needed' | 'service_outdated' | 'no_flasher' | 'unknown_module'
   */
  async start({ version } = {}) {
    if (this.active() || this.snapping || this.busy()) return 'busy';
    const why = this.reason();
    if (why) return why;
    if (!await this.zigbee._ensureKey(true)) return 'key_needed';
    const o = this.check(true);
    if (!o.available || !o.entry || String(version || '').toLowerCase() !== o.entry.version) return 'no_update';
    const info = this.zigbee.info || {};
    const dev = this.zigbee.device();
    this.job = {
      id: crypto.randomBytes(6).toString('hex'),
      state: 'running', step: 'backup', attempt: 0,
      module: o.module, device: dev.tty, from: o.installed, to: o.entry.version,
      entry: o.entry,
      before: { channel: info.channel ?? null, panid: info.panid ?? null, devices: this.zigbee.devices.size, up: this.zigbee.devicesUp },
      startedAt: new Date(this.now()).toISOString(), finishedAt: null, error: null, result: null, backup: null, req: null,
    };
    this._save();
    logger.info({ module: o.module, from: o.installed, to: o.entry.version }, 'radio: zigbee firmware update started');
    this.running = this._run();
    return 'accepted';
  }

  /** Nach dem Start des Gateways: einen unterbrochenen Auftrag erkennen und fortsetzen. */
  resume() {
    if (!this.active() || this.running) return false;
    const j = this.job;
    if (j.step === 'backup' || j.step === 'download') {
      this._finish('interrupted');
      return true;
    }
    logger.info({ step: j.step }, 'radio: zigbee firmware update resumed after a restart');
    this.running = this._run(true);
    return true;
  }

  async _run(resumed = false) {
    const j = this.job;
    this.zigbee.updating = true;
    try {
      if (j.step === 'backup') { await this._backup(); this._step('download'); }
      if (j.step === 'download') { await this._prepare(); this._step('stop'); }
      for (;;) {
        if (resumed) {
          resumed = false;
          // war der Wächter noch beim Schreiben? Dann weiter warten, sonst prüfen, was läuft
          const w = this._jobState();
          if (!(w && w.req === j.req && w.phase === 'flashing')) { this._step('check'); }
        }
        if (j.step === 'stop' || j.step === 'flash' || j.step === 'start') {
          const ok = await this._flash();
          this._step('check');
          if (!ok) {
            if (await this._again()) continue;
            const back = await this._waitBack();
            return this._finish(back ? 'flash_failed' : 'module_not_responding');
          }
        }
        const r = await this._verify();
        if (r === 'retry' && await this._again()) continue;
        if (r === 'retry') return this._finish(this.zigbee.reachable ? 'flash_failed' : 'module_not_responding');
        return this._finish(r);
      }
    } catch (e) {
      const code = String((e && e.code) || 'failed').replace(/[^a-z0-9_]/gi, '_').slice(0, 32);
      logger.warn({ code, err: e && e.message }, 'radio: zigbee firmware update failed');
      return this._finish(code);
    } finally {
      this.zigbee.hold = false;
      this.zigbee.updating = false;
      this._clearJobFiles();
      this.running = null;
      this.progress = null;
    }
  }

  _step(step) { this.job.step = step; this._save(); }

  /** Zweiter Versuch (höchstens MAX_ATTEMPTS): RaspBee II vorher über den Host zurücksetzen. */
  async _again() {
    const j = this.job;
    if (j.attempt >= MAX_ATTEMPTS) return false;
    logger.warn({ attempt: j.attempt }, 'radio: zigbee firmware not confirmed, trying again');
    if (j.module === 'RaspBee II') await this._hostReset();
    this._step('stop');
    return true;
  }

  // ─── Sicherung ────────────────────────────────────────────────────────
  async _backup() {
    const id = await this._snapshot(this.job.id.slice(0, 6), this.job);
    this.job.backup = id;
    this._save();
  }

  /** Warum gerade keine Sicherung geht (null = geht): Wächter mit Aufträgen (fw1), deCONZ läuft, Schlüssel. */
  backupReason() {
    if (!this.stateDir) return 'no_state';
    const svc = this.zigbee.service();
    if (svc !== 'managed') return svc === 'absent' ? 'not_running' : 'service_outdated';
    if (!this.watcherCaps().has('fw1')) return 'service_outdated';
    if (!this.zigbee.reachable || !this.zigbee.key) return 'not_running';
    return null;
  }

  /**
   * Sicherung außerhalb des Firmware-Auftrags (Zigbee-Diagnose: einmal pro Woche und vor dem
   * Kanalwechsel) – dieselbe Ablage, die letzten 3 bleiben. → Kennung der Sicherung.
   */
  async snapshot() {
    if (this.active() || this.snapping) throw fail('busy', 'another job runs');
    const why = this.backupReason();
    if (why) throw fail(why);
    this.snapping = true;
    try {
      return await this._snapshot(crypto.randomBytes(3).toString('hex'), null);
    } finally {
      this.snapping = false;
      try { fs.rmSync(path.join(this.ctlDir, 'fwjob.env'), { force: true }); } catch { /* egal */ }
    }
  }

  async _snapshot(suffix, job) {
    if (!this.stateDir) throw fail('backup_failed', 'no state directory');
    try { await this.client.exportConfig(this.zigbee.key); } catch (e) { throw fail('backup_failed', `export: ${e.code || e.message}`); }
    const req = this._order({ ACTION: 'backup' }, job);
    const end = this.now() + WATCH_MS;
    for (;;) {
      const w = this._jobState();
      if (w && w.req === req && w.phase === 'backup_ok') break;
      if ((w && w.req === req) || this.now() >= end) throw fail('backup_failed', 'watcher');
      await this.sleep(POLL_MS);
    }
    const src = path.join(this.ctlDir, 'backup.tar.gz');
    let buf;
    try {
      const st = fs.statSync(src);
      if (!st.isFile() || st.size < 20 || st.size > MAX_BACKUP_BYTES) throw fail('backup_failed', 'size');
      buf = fs.readFileSync(src);
    } catch (e) { throw fail('backup_failed', e.message); } finally { fs.rmSync(src, { force: true }); }
    if (buf[0] !== 0x1f || buf[1] !== 0x8b) throw fail('backup_failed', 'not gzip');
    const dir = path.join(this.stateDir, BACKUP_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const at = new Date(this.now());
    const id = `${at.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')}-${suffix}`;
    writeAtomic(path.join(dir, `deconz-${id}.tar.gz`), buf, 0o600);
    this._pruneBackups();
    logger.info({ bytes: buf.length }, 'radio: zigbee network backed up');
    return id;
  }

  /** Gespeicherte Sicherungen, neueste zuerst: [{ id, at, size }] */
  backups() {
    if (!this.stateDir) return [];
    let names = [];
    try { names = fs.readdirSync(path.join(this.stateDir, BACKUP_DIR)); } catch { return []; }
    const out = [];
    for (const n of names) {
      const m = /^deconz-((\d{8})-(\d{6})-[0-9a-f]{6})\.tar\.gz$/.exec(n);
      if (!m) continue;
      let size = 0;
      try { size = fs.statSync(path.join(this.stateDir, BACKUP_DIR, n)).size; } catch { continue; }
      const d = m[2]; const t = m[3];
      out.push({ id: m[1], at: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}Z`, size });
    }
    return out.sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  /** Inhalt einer Sicherung (Buffer) oder null. */
  backupFile(id) {
    if (!this.stateDir || typeof id !== 'string' || !/^\d{8}-\d{6}-[0-9a-f]{6}$/.test(id)) return null;
    try { return fs.readFileSync(path.join(this.stateDir, BACKUP_DIR, `deconz-${id}.tar.gz`)); } catch { return null; }
  }

  _pruneBackups() {
    for (const b of this.backups().slice(MAX_BACKUPS)) {
      try { fs.rmSync(path.join(this.stateDir, BACKUP_DIR, `deconz-${b.id}.tar.gz`), { force: true }); } catch { /* nächstes Mal */ }
    }
  }

  // ─── Firmware-Datei ───────────────────────────────────────────────────
  async _prepare() {
    const e = this.job.entry;
    const dir = path.join(this.stateDir, FW_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, e.file);
    if (sha256File(file) !== e.sha256) {
      // alte Dateien weg: es liegt höchstens eine Firmware hier
      for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { force: true });
      const tmp = `${file}.part`;
      let r;
      try { r = await this.download(e.url, tmp, { maxBytes: MAX_FW_BYTES }); } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw fail(err.code === 'too_large' ? 'checksum_mismatch' : 'download_failed', err.message);
      }
      if (!r || r.sha256 !== e.sha256 || r.bytes !== e.size) {
        fs.rmSync(tmp, { force: true });
        throw fail('checksum_mismatch', 'sha256 or size differs');
      }
      fs.renameSync(tmp, file);
      logger.info({ file: e.file }, 'radio: zigbee firmware downloaded and verified');
    }
  }

  // ─── Schreiben (Wächter) ──────────────────────────────────────────────
  /** Einen Auftrag an den Wächter geben → Kennung. */
  _order(fields, job = this.job) {
    const req = crypto.randomBytes(6).toString('hex');
    const lines = [`JOB=${req}`, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)];
    writeAtomic(path.join(this.ctlDir, 'fwjob.env'), lines.join('\n') + '\n');
    if (job) {
      job.req = req;
      this._save();
    }
    return req;
  }

  /** { req, phase, code, at } aus /gc-radio/fwjob.state oder null. */
  _jobState() {
    const m = JOBSTATE_RE.exec(readText(path.join(this.ctlDir, 'fwjob.state'), 256) || '');
    return m ? { req: m[1], phase: m[2], code: m[3], at: Number(m[4]) } : null;
  }

  _watcherAlive() {
    const w = this.zigbee.watcher();
    return !!(w && w.alive);
  }

  /** Firmware schreiben lassen → true, wenn GCFFlasher „firmware successful written“ meldet. */
  async _flash() {
    const j = this.job;
    const e = j.entry;
    let req = j.req;
    const w0 = this._jobState();
    const resumedFlashing = w0 && req && w0.req === req && w0.phase === 'flashing';
    if (!resumedFlashing) {
      // die geprüfte Datei aus /state noch einmal prüfen und dem Wächter hinlegen
      await this._prepare();
      j.attempt += 1;
      this.zigbee.hold = true;
      const src = path.join(this.stateDir, FW_DIR, e.file);
      req = crypto.randomBytes(6).toString('hex');
      const name = `fw-${req}.gcf`;
      for (const n of this._ctlList()) if (/^fw-[0-9a-f]{12}\.gcf$/.test(n)) fs.rmSync(path.join(this.ctlDir, n), { force: true });
      fs.copyFileSync(src, path.join(this.ctlDir, name));
      fs.rmSync(path.join(this.ctlDir, 'fwjob.log'), { force: true });
      writeAtomic(path.join(this.ctlDir, 'fwjob.env'), `JOB=${req}\nACTION=flash\nFILE=${name}\nSHA256=${e.sha256}\n`);
      j.req = req;
      this._step('stop');
      logger.info({ module: j.module, to: e.version, attempt: j.attempt }, 'radio: zigbee firmware handed to the watcher');
    } else this.zigbee.hold = true;
    const started = this.now();
    let flashingSince = 0;
    for (;;) {
      const w = this._jobState();
      if (w && w.req === req) {
        if (w.phase === 'invalid') throw fail('flash_failed', `watcher refused (${w.code})`);
        if (w.phase === 'flashing') {
          if (!flashingSince) { flashingSince = this.now(); this._step('flash'); }
          this.progress = parseFlashLog(readText(path.join(this.ctlDir, 'fwjob.log'), 2 * 1024 * 1024)).progress;
        }
        if (w.phase === 'flash_done') {
          const r = parseFlashLog(readText(path.join(this.ctlDir, 'fwjob.log'), 2 * 1024 * 1024));
          this.progress = r.ok ? 100 : this.progress;
          this._step('start');
          fs.rmSync(path.join(this.ctlDir, 'fwjob.env'), { force: true });
          this.zigbee.hold = false;
          logger.info({ ok: r.ok, code: w.code }, 'radio: zigbee firmware writer finished');
          return r.ok;
        }
      } else if (this.now() - started > FLASH_START_MS) {
        // der Wächter hat den Auftrag nicht angenommen (Dienst gestoppt oder zu alt)
        this.zigbee.hold = false;
        throw fail(this._watcherAlive() ? 'flash_failed' : 'service_stopped', 'watcher did not start');
      }
      if (this.now() - started > FLASH_MAX_MS) { this.zigbee.hold = false; throw fail('timeout', 'flash took too long'); }
      if (flashingSince && !this._watcherAlive() && this.now() - flashingSince > 2 * ALIVE_S * 1000) {
        this.zigbee.hold = false;
        throw fail('service_stopped', 'watcher gone while flashing');
      }
      await this.sleep(POLL_MS);
    }
  }

  _ctlList() { try { return fs.readdirSync(this.ctlDir); } catch { return []; } }

  /** Warten, bis deCONZ das Modul wieder spricht (Firmware-Version bekannt) → true/false. */
  async _waitBack() {
    const end = this.now() + BACK_MAX_MS;
    for (;;) {
      await this.zigbee.tick();
      if (this.zigbee.reachable && this.zigbee.info && this.zigbee.info.firmware && this.zigbee.info.rfconnected !== false) return true;
      if (this.now() >= end) return false;
      await this.sleep(POLL_MS * 2);
    }
  }

  /** Nach dem Schreiben prüfen → 'done' | 'network_changed' | 'version_mismatch' | 'retry'. */
  async _verify() {
    const j = this.job;
    if (!await this._waitBack()) return 'retry';
    const info = this.zigbee.info;
    if (info.firmware !== j.to) {
      logger.warn({ running: info.firmware, wanted: j.to }, 'radio: zigbee firmware version differs after the update');
      return j.attempt < MAX_ATTEMPTS ? 'retry' : 'version_mismatch';
    }
    // Geräte melden sich zurück (Batteriegeräte oft erst nach Minuten): höchstens 2 Min. warten
    const end = this.now() + DEVICES_WAIT_MS;
    const want = Number.isInteger(j.before.up) ? j.before.up : j.before.devices;
    while ((this.zigbee.devicesUp || 0) < want && this.now() < end) {
      await this.sleep(POLL_MS * 5);
      await this.zigbee.tick();
    }
    const sameChannel = j.before.channel === null || info.channel === j.before.channel;
    const sameNetwork = j.before.panid === null || info.panid === j.before.panid;
    j.result = {
      version: info.firmware, channel: info.channel, sameChannel, sameNetwork,
      devicesBack: this.zigbee.devicesUp, devicesTotal: this.zigbee.devices.size,
      durationS: Math.round((this.now() - Date.parse(j.startedAt)) / 1000),
    };
    return sameChannel && sameNetwork ? 'done' : 'network_changed';
  }

  /** RaspBee II: Reset über GPIO17 durch den Host (nur Pi-Image, nur auf Anfrage). */
  async _hostReset() {
    const prof = this.hostProfile() || {};
    if (prof.raspbee_reset !== true || !this.stateDir) return false;
    const flag = path.join(this.stateDir, RESET_FLAG);
    const done = `${flag}.done`;
    const at = this.now();
    try {
      fs.rmSync(done, { force: true });
      writeAtomic(flag, JSON.stringify({ at: new Date(at).toISOString() }) + '\n', 0o600);
    } catch (e) { logger.warn({ err: e.message }, 'radio: raspbee reset not requested'); return false; }
    const end = at + RESET_WAIT_MS;
    for (;;) {
      await this.sleep(POLL_MS);
      const t = readText(done, 1024);
      if (t) {
        let ok = false;
        try { ok = JSON.parse(t).ok === true; } catch { ok = false; }
        logger.info({ ok }, 'radio: raspbee reset by the host');
        return ok;
      }
      if (this.now() >= end) { fs.rmSync(flag, { force: true }); logger.warn('radio: host did not reset the raspbee'); return false; }
    }
  }

  // ─── Abschluss und Zustand ────────────────────────────────────────────
  _finish(outcome) {
    const j = this.job;
    j.state = outcome === 'done' ? 'done' : 'failed';
    j.finishedAt = new Date(this.now()).toISOString();
    j.error = outcome === 'done' ? null : { code: outcome, hint: HINTS[outcome] || 'retry_later' };
    this._save();
    this.checkedFor = null;
    if (outcome === 'done') logger.info({ module: j.module, version: j.to }, 'radio: zigbee firmware updated');
    else logger.warn({ module: j.module, code: outcome }, 'radio: zigbee firmware update failed');
    return outcome;
  }

  _clearJobFiles() {
    for (const n of this._ctlList()) {
      if (n === 'fwjob.env' || /^fw-[0-9a-f]{12}\.gcf$/.test(n) || n === 'backup.tar.gz') {
        try { fs.rmSync(path.join(this.ctlDir, n), { force: true }); } catch { /* egal */ }
      }
    }
  }

  _loadJob() {
    if (!this.stateDir) return null;
    try {
      const j = JSON.parse(readText(path.join(this.stateDir, JOB_FILE)) || 'null');
      if (!j || typeof j !== 'object' || !/^[0-9a-f]{12}$/.test(String(j.id)) || !STEPS.includes(j.step)) return null;
      if (j.req !== null && !REQ_RE.test(String(j.req))) j.req = null;
      // die Datei ist von uns, aber die Firmware nehmen wir nur aus der Liste dieses Releases
      const e = j.entry && validEntries({ firmware: [j.entry] })[0];
      const listed = e && this.entries.find((x) => x.file === e.file && x.sha256 === e.sha256);
      if (!listed) { if (j.state === 'running') { j.state = 'failed'; j.error = { code: 'interrupted', hint: HINTS.interrupted }; } j.entry = null; }
      return j;
    } catch { return null; }
  }

  _save() {
    if (!this.stateDir || !this.job) return;
    try { writeAtomic(path.join(this.stateDir, JOB_FILE), JSON.stringify(this.job) + '\n', 0o600); } catch (e) { logger.warn({ err: e.message }, 'radio: firmware job not stored'); }
  }

  /** features.radio.zigbee.firmwareUpdate (klein). */
  telemetry() {
    const o = this.offer();
    const reason = this.active() ? null : this.reason();
    const j = this.job;
    const backups = this.backups();
    return {
      module: o.module,
      installed: o.installed,
      latest: o.latest,
      available: o.available,
      checkedAt: this.checkedAt ? new Date(this.checkedAt).toISOString() : null,
      canUpdate: !this.active() && !reason && o.available,
      reason,
      job: j ? {
        id: j.id, state: j.state, step: j.step, progress: j.state === 'running' && j.step === 'flash' ? this.progress : null,
        attempt: j.attempt, module: j.module, from: j.from, to: j.to, startedAt: j.startedAt, finishedAt: j.finishedAt,
        backup: j.backup, error: j.error, result: j.result,
      } : null,
      backups: backups.length,
      lastBackupAt: backups.length ? backups[0].at : null,
    };
  }
}

module.exports = { FirmwareUpdater, validEntries, latestFor, moduleOf, versionNum, platformOf, parseFlashLog, MODULES, HINTS, JOB_FILE, RESET_FLAG };
