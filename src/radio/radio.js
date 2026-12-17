'use strict';

// Funk (Phase 3c, Schritt 2 – Vertrag „Funk“, docs/radio.md): Erkennung der
// Funksticks und Bluetooth-Adapter, Zigbee über deCONZ oder zigbee2mqtt (an/aus,
// Anlernen, Geräte), Thread über einen OpenThread Border Router und passives
// Bluetooth (auch verschlüsselte Sensoren mit Schlüssel aus GateControl).
// Gesteuert über features.radio aus dem Config-Pull; Zustand für die Telemetrie
// (features.radio) und die Management-API (/api/radio/*).
//
// Ein Stick bedient genau einen Funk: zuerst Zigbee (der gewählte Dienst), dann
// Thread mit einem anderen Stick. Passt nur ein Stick, meldet Thread „stick_busy“.
// In GateControl lässt sich je Stick von Hand festlegen, wofür er dient
// (features.radio.sticks, Capability radio-stick-assign) – das geht vor.
//
// Touchlink (touchlink.js, Capability radio-touchlink) und das Firmware-Update
// des deCONZ-Funkmoduls (firmware.js, Capability radio-firmware) hängen hier an:
// Während eines Firmware-Updates sagt das Gateway Anlernen, Entsperren und
// Touchlink mit 409 firmware_update ab.
//
// „Für Amazon Alexa freigeben“ (features.radio.alexa, Capability radio-alexa,
// nur Pi-Image): Alexa findet deCONZ-Geräte nur über die Hue-Bridge-Emulation,
// und die verlangt den deCONZ-Webserver auf Port 80. Port 80 hat dort die
// Gateway-Seite (GC_SETUP_ALT_PORT). Ablauf: erst gibt die Seite Port 80 frei
// (attachPort80 → setup/controller.js), dann schreibt zigbee.js WEB_PORT=80 in
// zigbee.env und der Wächter startet deCONZ neu. Aus: zuerst deCONZ zurück auf
// 8090, die Seite nimmt sich Port 80 wieder, sobald er frei ist.
//
// Zigbee-Diagnose (diag/diag.js, Capabilities radio-diag, radio-channel, radio-netmap): Note,
// Befunde, Verlauf je Gerät, Zeitleiste, Pi-Prüfungen, Kanalvorschlag und geführter Kanalwechsel.
// Während eines Kanalwechsels sagt das Gateway Firmware-Update und Touchlink ab (busy).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detect } = require('./detect');
const { normalizeRadio } = require('./config');
const { Zigbee } = require('./zigbee');
const { Zigbee2Mqtt } = require('./z2m');
const { ThreadBorderRouter } = require('./thread');
const { BleScanner } = require('./ble');
const { ContactFeed } = require('./contacts');
const { BleKeyStore } = require('./blekeys');
const { createDeconzClient } = require('./deconz');
const { WEB_PORT, ALEXA_PORT } = require('./zigbee');
const { Touchlink } = require('./touchlink');
const { FirmwareUpdater } = require('./firmware');
const { RadioDiag } = require('./diag/diag');
const { loop } = require('../features/status');
const logger = require('../logger');

const DETECT_MS = 30_000;
const ZIGBEE_MS = 60_000;
const PAIR_MS = 5_000;
const CONTACTS_MS = 2_000;
const HOST_PROFILE_MAX = 8192;
const START_FLAG = 'radio-start';
const START_FLAG_EVERY_MS = 10 * 60_000;
const HOST_SERVICES = ['deconz', 'zigbee2mqtt', 'otbr'];

function readHostProfile(stateDir) {
  if (!stateDir) return null;
  try {
    const file = path.join(stateDir, 'hardware.json');
    if (fs.statSync(file).size > HOST_PROFILE_MAX) return null;
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch { return null; }
}

/** Name der LAN-Schnittstelle mit der primären LAN-Adresse (für den Border Router) oder null. */
function lanInterface() {
  try {
    const { primaryLanIp } = require('../discovery/lanInterfaces');
    const { defaultGatewayIp } = require('../health/telemetry');
    const ip = primaryLanIp(defaultGatewayIp());
    if (!ip) return null;
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      if ((addrs || []).some((a) => a.family === 'IPv4' && a.address === ip)) return name;
    }
  } catch { /* keine Schnittstelle */ }
  return null;
}

const usable = (s) => !!(s && s.tty && s.dev);

/** Läuft das Heimnetz des Gateways über WLAN? (für die Diagnose: „WLAN des Pi benutzt“) */
function defaultLanWifi() {
  const { lanWifi } = require('../discovery/lanInterfaces');
  const { defaultGatewayIp } = require('../health/telemetry');
  return lanWifi(defaultGatewayIp());
}

/** „0x0015…“ oder „00:15:…“ → „00:15:…“ (Zeitleiste) oder null. */
function macOfAny(v) {
  const s = String(v || '').toLowerCase();
  if (/^0x[0-9a-f]{16}$/.test(s)) return s.slice(2).match(/../g).join(':');
  return /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/.test(s) ? s : null;
}

/**
 * Welcher Stick welchen Funk bedient (ein Stick – ein Dienst).
 *
 * choices: Map Kennung → 'zigbee' | 'thread' | 'none' (von Hand in GateControl festgelegt,
 * features.radio.sticks). Die Wahl von Hand geht vor; „automatisch“ verteilt nur Sticks ohne
 * Wahl – und nur an einen Funk, für den kein Stick von Hand festgelegt ist. Fehlt der von Hand
 * gewählte Stick, wartet der Funk auf ihn (`…Missing`) und nimmt keinen anderen.
 *
 * @returns {{ autoSticks, zigbeeManual, zigbeePick, zigbeeMissing, z2mStick, z2mMissing,
 *   threadManual, threadStick, threadMissing, threadBusy, z2mWant?, deconzStick? }}
 */
function planSticks(sticks, choices = new Map()) {
  const choice = (s) => choices.get(s.id) || 'auto';
  const autoSticks = sticks.filter((s) => choice(s) === 'auto');
  const wanted = (use) => [...choices.values()].includes(use);
  const zigbeeManual = wanted('zigbee');
  const threadManual = wanted('thread');
  // mehrere Sticks für denselben Funk: der zuerst festgelegte, der eingesteckt ist (Reihenfolge der Einstellung, nie die ttyACM-Nummer)
  const pick = (use) => {
    for (const [id, u] of choices) {
      if (u !== use) continue;
      const s = sticks.find((x) => x.id === id);
      if (s) return s;
    }
    return null;
  };
  const zigbeePick = zigbeeManual ? pick('zigbee') : null;
  const threadPick = threadManual ? pick('thread') : null;
  return {
    autoSticks, choice, zigbeeManual, zigbeePick, zigbeeMissing: zigbeeManual && !zigbeePick,
    threadManual, threadPick, threadMissing: threadManual && !threadPick,
  };
}

/** Welcher Stick welchen Funk bedient (ein Stick – ein Dienst); deconzStick hat Zigbee schon (deCONZ). */
function assignSticks(sticks, { z2m, thread, deconzStick, choices = new Map() }) {
  const p = planSticks(sticks, choices);
  let z2mStick = null;
  if (z2m) {
    if (p.zigbeeManual) z2mStick = p.zigbeePick && usable(p.zigbeePick) && p.zigbeePick.z2m ? p.zigbeePick : null;
    else {
      // zigbee2mqtt: zuerst Sticks, die deCONZ nicht spricht (reine Zigbee-Sticks vor Multi-Sticks), dann ConBee/RaspBee
      const a = p.autoSticks;
      z2mStick = a.find((s) => usable(s) && s.z2m && !s.deconz && s.kind === 'zigbee')
        || a.find((s) => usable(s) && s.z2m && !s.deconz) || a.find((s) => usable(s) && s.z2m) || null;
    }
  }
  const zigbeeStick = deconzStick || z2mStick;
  let threadStick = null;
  let busy = false;
  if (thread) {
    if (p.threadManual) threadStick = p.threadPick && usable(p.threadPick) ? p.threadPick : null;
    else {
      const cand = p.autoSticks.filter((s) => usable(s) && s.thread);
      threadStick = cand.find((s) => s.kind === 'thread' && s !== zigbeeStick) || cand.find((s) => s !== zigbeeStick) || null;
      // der einzige passende Stick dient schon Zigbee (automatisch oder von Hand)
      busy = !threadStick && sticks.some((s) => usable(s) && s.thread && s === zigbeeStick);
    }
  }
  return {
    z2mStick, threadStick, threadBusy: busy,
    zigbeeManual: p.zigbeeManual, zigbeeMissing: p.zigbeeMissing, zigbeePick: p.zigbeePick,
    threadManual: p.threadManual, threadMissing: p.threadMissing, threadPick: p.threadPick, choice: p.choice,
  };
}

/**
 * Hinweis zu einem von Hand festgelegten Stick (null = passt):
 *   second     ein anderer Stick ist schon für diesen Funk festgelegt – dieser bleibt frei
 *   radio_off  der gewählte Funk ist aus
 *   no_adapter zigbee2mqtt kennt keinen Adapter für diesen Stick (er bleibt frei)
 *   fit        laut Erkennung passt der Stick nicht zum Dienst (er wird trotzdem genommen – Hinweis, keine Sperre)
 */
function stickNote(s, use, { a, stack, zigbeeOn, threadOn }) {
  if (use === 'zigbee') {
    if (s !== a.zigbeePick) return 'second';
    if (!zigbeeOn) return 'radio_off';
    if (stack === 'zigbee2mqtt' && !s.z2m) return 'no_adapter';
    if ((stack !== 'zigbee2mqtt' && !s.deconz) || s.kind === 'thread') return 'fit';
    return null;
  }
  if (use === 'thread') {
    if (s !== a.threadPick) return 'second';
    if (!threadOn) return 'radio_off';
    return s.thread ? null : 'fit';
  }
  return null;
}

class RadioService {
  constructor({ reporter = null, stateDir = null, ctlDir = '/gc-radio', sysRoot = '/sys', devRoot = '/dev', procRoot = '/proc', client = null, now = Date.now, ble = null,
    z2m = null, thread = null, keys = null, serverUrl = null, apiToken = null, getInfra = lanInterface, firmware = null, touchlink = null, sleep, diag = null, lanWifi = defaultLanWifi }) {
    Object.assign(this, { stateDir, sysRoot, devRoot, now, getInfra });
    this.cfg = normalizeRadio(undefined);
    this.hostProfile = null;
    this.hostWants = new Set();
    this.lastStartFlag = 0;
    const askHost = (svc) => this._askHost(svc);
    // alle Zugriffe auf deCONZ (Status, Anlernen, Firmware, Touchlink) folgen dem Port in zigbee.env
    if (!client) client = createDeconzClient({ port: () => (this.zigbee ? this.zigbee.webPort() : WEB_PORT) });
    this.port80Fn = null;          // Gateway-Seite: Port 80 freigeben (true) / zurücknehmen (false) → Promise
    this.port80 = { want: false, free: false, seq: 0 };
    this.configured = false;       // erst nach dem ersten features.radio entscheiden (deCONZ nicht vorher von Port 80 holen)
    this.zigbee = new Zigbee({ client, stateDir, ctlDir, now, askHost, wish: () => this._wish() });
    this.z2m = z2m || new Zigbee2Mqtt({ stateDir, ctlDir, reporter, now, askHost });
    this.thread = thread || new ThreadBorderRouter({ ctlDir, now, procRoot, askHost });
    for (const x of [this.z2m, this.thread]) if (!x.askHost) x.askHost = askHost;
    this.client = client;
    this.firmware = firmware || new FirmwareUpdater({ zigbee: this.zigbee, client, stateDir, ctlDir, now, ...(sleep ? { sleep } : {}),
      hostProfile: () => this.hostProfile, busy: () => this.touchlink.state !== 'idle' || !!(this.diag && this.diag.channel.busy()) });
    this.touchlink = touchlink || new Touchlink({ stack: () => this.cfg.stack, zigbee: this.zigbee, z2m: this.z2m, client, now, ...(sleep ? { sleep } : {}),
      locked: () => this.firmware.active() || !!(this.diag && this.diag.channel.busy()), kick: () => this._kick() });
    this.diag = diag || new RadioDiag({ zigbee: this.zigbee, z2m: this.z2m, client, firmware: this.firmware, touchlink: this.touchlink, stateDir, sysRoot, now, ...(sleep ? { sleep } : {}),
      stack: () => this.cfg.stack, ble: () => this.cfg.ble, lanWifi });
    this.resumed = false;
    this.keys = keys || new BleKeyStore({ serverUrl, apiToken, stateDir });
    this.ble = ble || new BleScanner({ reporter, now, keys: this.keys });
    if (!this.ble.keys) this.ble.keys = this.keys;
    this.found = { sticks: [], bluetooth: [] };
    this.assigned = assignSticks([], { z2m: false, thread: false, deconzStick: null });
    this.started = false;
    this.detectLoop = loop(() => this.refresh(), () => DETECT_MS);
    this.zigbeeLoop = loop(() => this._tick(), () => (this.zigbee.pairing() || this.z2m.pairing() || this.firmware.active() || this.touchlink.state !== 'idle' ? PAIR_MS : ZIGBEE_MS));
    // Fensterkontakte für Edge-Teile (contacts.js, Capability radio-contacts): Bluetooth und zigbee2mqtt
    this.contacts = new ContactFeed({
      now,
      ble: () => (this.cfg.ble ? this.ble.list() : []),
      z2m: () => (this._z2m() && typeof this.z2m.contacts === 'function' ? this.z2m.contacts() : []),
    });
    this.contactsLoop = loop(() => this.contacts.tick(), () => CONTACTS_MS);
  }

  /** Den MQTT-Broker des Gateways anhängen (für zigbee2mqtt und die Fensterkontakte, bootstrap.js). */
  attachMqtt(mqtt) {
    this.z2m.attach(mqtt);
    this.contacts.attach(mqtt);
  }

  _wish() {
    return { stack: this.cfg.stack, z2m: this.cfg.stack === 'zigbee2mqtt' && this.cfg.zigbee !== false, thread: this.cfg.thread === true };
  }

  /** Pi-Image: der Host soll fehlende Funk-Dienste anlegen (ein Flag, alle Dienste; höchstens alle 10 Min.). */
  _askHost(service) {
    if (!HOST_SERVICES.includes(service)) return false;
    if (!this.stateDir || !(this.hostProfile && this.hostProfile.radio_start === true)) return false;
    const before = [...this.hostWants].sort().join();
    this.hostWants.add(service);
    const list = [...this.hostWants].sort();
    if (list.join() === before && this.now() - this.lastStartFlag < START_FLAG_EVERY_MS) return true;
    try {
      const tmp = path.join(this.stateDir, `.${START_FLAG}.${process.pid}`);
      fs.writeFileSync(tmp, JSON.stringify({ zigbee: true, services: list, at: new Date(this.now()).toISOString() }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, path.join(this.stateDir, START_FLAG));
      this.lastStartFlag = this.now();
      logger.info({ services: list }, 'radio: asked the host to start radio services');
      return true;
    } catch (e) { logger.warn({ err: e.message }, 'radio: radio-start not written'); return false; }
  }

  /** Hardware neu ansehen und alle Teile nachziehen (alle 30 s, wirft nie). */
  refresh() {
    try {
      const hostProfile = readHostProfile(this.stateDir);
      this.hostProfile = hostProfile;
      this.found = detect({ sysRoot: this.sysRoot, devRoot: this.devRoot, hostProfile });
      const z2mMode = this.cfg.stack === 'zigbee2mqtt';
      // „automatisch“ schaltet nur deCONZ von selbst ein; wer zigbee2mqtt wählt, will es (außer ausdrücklich aus)
      const z2mWant = z2mMode && this.cfg.zigbee !== false;
      const choices = new Map(this.cfg.sticks.map((e) => [e.id, e.use]));
      const plan = planSticks(this.found.sticks, choices);
      // deCONZ: von Hand gewählt → genau dieser Stick, sonst der erste ConBee/RaspBee unter den automatischen
      this.zigbee.apply({ mode: z2mMode ? false : this.cfg.zigbee, sticks: plan.autoSticks, hostProfile, manual: !z2mMode && plan.zigbeeManual ? { stick: plan.zigbeePick } : null });
      const deconzStick = !z2mMode && this.zigbee.want() ? this.zigbee.device() : null;
      this.assigned = assignSticks(this.found.sticks, { z2m: z2mWant, thread: this.cfg.thread, deconzStick, choices });
      const a = this.assigned;
      this.z2m.apply({ want: z2mWant, stick: a.zigbeeManual ? (usable(a.zigbeePick) ? a.zigbeePick : null) : a.z2mStick, missing: a.zigbeeMissing });
      this.thread.apply({ want: this.cfg.thread, stick: a.threadStick, infra: this.cfg.thread ? this.getInfra() : null, busy: a.threadBusy, manual: a.threadManual, missing: a.threadMissing });
      this.ble.apply({ enabled: this.cfg.ble, adapters: this.found.bluetooth });
      this._syncAlexa();
      if (this.hostWants.size && this.stateDir && !fs.existsSync(path.join(this.stateDir, START_FLAG))) {
        // der Host hat das Flag verbraucht: nur noch fragen, was weiter fehlt
        for (const s of [...this.hostWants]) {
          const svc = s === 'deconz' ? this.zigbee.service() : (s === 'zigbee2mqtt' ? this.z2m.service() : this.thread.service());
          if (svc !== 'absent') this.hostWants.delete(s);
        }
      }
    } catch (e) { logger.warn({ err: e.message }, 'radio: detection failed'); }
  }

  // ─── Für Amazon Alexa freigeben ───────────────────────────────────────
  /** Die Gateway-Seite (Port 80) anhängen: fn(true) gibt Port 80 frei, fn(false) nimmt ihn zurück (profiles/home.js). */
  attachPort80(fn) {
    this.port80Fn = typeof fn === 'function' ? fn : null;
    this.port80 = { want: false, free: false, seq: this.port80.seq + 1 };
    this._syncAlexa();
  }

  /** Warum Alexa gerade nicht geht (null = geht): stack | zigbee_off | service_outdated | not_running. */
  _alexaReason() {
    if (this._z2m()) return 'stack';
    if (!this.zigbee.want()) return 'zigbee_off';
    if (!this.zigbee.watcherCaps().has('web80')) return this.zigbee.service() === 'managed' ? 'service_outdated' : 'not_running';
    return null;
  }

  /** Pi-Image (Dienst deconz mit Wächter vom Host) oder ein Wächter, der Port 80 kann → Schalter in GateControl anbieten. */
  alexaCapable() {
    return !!(this.hostProfile && this.hostProfile.radio_start === true) || this.zigbee.watcherCaps().has('web80');
  }

  /** Port 80 erst freigeben lassen, dann deCONZ auf Port 80; aus: deCONZ zurück auf 8090, Seite nimmt Port 80 wieder. */
  _syncAlexa() {
    if (!this.configured) return;
    const want = this.cfg.alexa === true && this._alexaReason() === null;
    const p = this.port80;
    if (want !== p.want) {
      p.want = want;
      // deCONZ hat Port 80 schon (Neustart des Gateways): gleich weiter, die Seite versucht es dann nicht mehr
      p.free = !this.port80Fn || (want && this.zigbee.webPort() === ALEXA_PORT);
      const seq = ++p.seq;
      if (this.port80Fn) {
        const fn = this.port80Fn;
        Promise.resolve().then(() => fn(want)).then(() => {
          if (seq !== this.port80.seq || !want) return;
          this.port80.free = true;
          this._syncAlexa();
        }, (e) => logger.warn({ err: e && e.message }, 'radio: port 80 not handed over'));
      }
      logger.info({ alexa: want }, want ? 'radio: alexa – the gateway page hands port 80 to deCONZ' : 'radio: alexa off – deCONZ back on port 8090');
    }
    const web80 = want && p.free;
    if (web80 !== this.zigbee.web80) this.zigbee.apply({ web80 });
  }

  /** features.radio.zigbee.alexa: { enabled, available, reason, state: off | switching | active | unavailable } */
  _alexaTelemetry() {
    const reason = this._alexaReason();
    const enabled = this.cfg.alexa === true;
    const active = enabled && this.zigbee.webPort() === ALEXA_PORT && this.zigbee.reachable;
    let state = 'off';
    if (enabled) state = reason !== null ? 'unavailable' : active ? 'active' : 'switching';
    return { enabled, available: reason === null, reason, state };
  }

  async _tick() {
    if (!this.firmware.running) await this.zigbee.tick();   // während des Updates fragt firmware.js selbst
    await this.thread.tick();
    if (this.started) await this.diag.afterPoll();
    if (this._z2m()) return;
    // nach dem Start: ein unterbrochenes Firmware-Update fortsetzen (einmal, sobald der Zustand bekannt ist)
    if (!this.resumed) { this.resumed = true; this.firmware.resume(); }
    if (!this.firmware.active()) this.firmware.check();      // „Update verfügbar“: einmal am Tag
  }

  /** features.radio aus dem Config-Pull (undefined = älterer Server: Zigbee automatisch, Rest aus). */
  async apply(raw) {
    this.cfg = normalizeRadio(raw);
    this.configured = true;
    this.refresh();
    // Schlüssel verschlüsselter Sensoren nur bei geändertem Stand holen (nie im Config-Pull selbst)
    this.keys.sync(this.cfg.ble ? this.cfg.bleKeys : null).then((fresh) => {
      if (fresh) logger.info({ sensors: this.keys.size }, 'radio: bluetooth keys loaded');
    }, (e) => logger.warn({ err: e.message }, 'radio: bluetooth keys not loaded'));
    if (!this.started) {
      this.started = true;
      this.detectLoop.start(DETECT_MS);
      this.zigbeeLoop.start(2_000);
      this.contactsLoop.start(CONTACTS_MS);
      this.diag.start();
    }
  }

  stop() {
    this.detectLoop.stop();
    this.zigbeeLoop.stop();
    this.contactsLoop.stop();
    this.diag.stop();
    this.ble.stop();
    this.z2m.stop();
    this.started = false;
  }

  /** Nach dem Anlernen sofort öfter fragen. */
  _kick() {
    this.zigbeeLoop.stop();
    this.zigbeeLoop.start(PAIR_MS);
  }

  _z2m() { return this.cfg.stack === 'zigbee2mqtt'; }

  async requestPair(body) {
    const seconds = body && Number.isInteger(body.seconds) ? body.seconds : 180;
    try {
      const r = this._z2m() ? await this.z2m.pair(seconds) : await this.zigbee.pair(seconds);
      if (r === 'accepted') this._kick();
      return r;
    } catch (e) { logger.warn({ err: e.message }, 'radio: pairing not started'); return 'failed'; }
  }

  // ─── Touchlink (touchlink.js) ─────────────────────────────────────────
  /** action: scan | identify | reset → 'accepted' | 'busy' | 'not_running' | 'key_needed' | 'firmware_update' | 'not_found' */
  async requestTouchlink(action, body) {
    if (!this.zigbee.want() && !this.z2m.wanted) return 'not_running';
    try {
      if (action === 'scan') return await this.touchlink.scan();
      if (action === 'identify') return await this.touchlink.identify(body && body.ieee);
      if (action === 'reset') return await this.touchlink.reset(body && body.ieee);
      return 'invalid';
    } catch (e) { logger.warn({ err: e.message }, 'radio: touchlink not started'); return 'failed'; }
  }
  touchlinkResult() { return this.touchlink.result(); }

  // ─── Firmware des Funkmoduls (firmware.js) ────────────────────────────
  /** → 'accepted' | 'busy' | 'no_update' | 'not_deconz' | … (firmware.start) */
  async requestFirmwareUpdate(body) {
    if (this._z2m()) return 'not_deconz';
    try {
      const r = await this.firmware.start({ version: body && body.version });
      if (r === 'accepted') this._kick();
      return r;
    } catch (e) { logger.warn({ err: e.message }, 'radio: firmware update not started'); return 'failed'; }
  }
  async firmwareStatus(force = false) {
    if (!this._z2m() && !this.firmware.running) await this.zigbee.tick();
    if (!this._z2m()) this.firmware.check(force);
    return { ...this._firmwareTelemetry(), backupList: this.firmware.backups() };
  }
  firmwareBackup(id) { return this.firmware.backupFile(id); }

  _firmwareTelemetry() {
    if (this._z2m()) {
      // zigbee2mqtt: nur anzeigen, was der Stick meldet – Updates macht GateControl dort nicht
      const t = this.z2m.telemetry();
      return { module: t.model, installed: t.firmware, latest: null, available: false, checkedAt: null, canUpdate: false, reason: 'not_deconz', job: null, backups: 0, lastBackupAt: null };
    }
    return this.firmware.telemetry();
  }

  async requestUnlock() {
    if (this._z2m()) return 'not_running';
    try { return await this.zigbee.unlock(); } catch (e) { logger.warn({ err: e.message }, 'radio: unlock failed'); return 'failed'; }
  }

  async requestRetry() {
    this.refresh();
    if (this._z2m()) return 'accepted';
    return this.zigbee.retry();
  }

  /** zigbee2mqtt: Gerät entfernen / schalten. */
  async requestRemove(body) {
    if (!this._z2m()) return 'not_running';
    try { return await this.z2m.remove(body && body.ieee); } catch (e) { logger.warn({ err: e.message }, 'radio: zigbee device not removed'); return 'failed'; }
  }
  async requestSet(body) {
    if (!this._z2m()) return 'not_running';
    try {
      const r = await this.z2m.set(body && body.ieee, body && body.set);
      if (r === 'accepted' && body && typeof body.ieee === 'string') this.diag.noteCommand(macOfAny(body.ieee), body.set);
      return r;
    } catch (e) { logger.debug({ err: e.message }, 'radio: zigbee command failed'); return 'failed'; }
  }

  /** Thread: Netz anlegen / beitreten / Datensatz. */
  async requestThreadForm(body) {
    if (!this.cfg.thread) return 'disabled';
    try { return await this.thread.form(body && body.name); } catch (e) { logger.warn({ err: e.message }, 'radio: thread network not formed'); return 'failed'; }
  }
  async requestThreadJoin(body) {
    if (!this.cfg.thread) return 'disabled';
    try { return await this.thread.join(body && body.dataset); } catch (e) { logger.warn({ code: e.code }, 'radio: thread dataset not taken over'); return 'failed'; }
  }
  async requestThreadDataset() {
    if (!this.cfg.thread) return { outcome: 'disabled' };
    try { return await this.thread.dataset(); } catch (e) { logger.warn({ code: e.code }, 'radio: thread dataset not read'); return { outcome: 'failed' }; }
  }

  /** features.radio der Telemetrie (klein halten: Heartbeat ≤ 16 KB). */
  featureTelemetry() {
    const thread = this.found.sticks.filter((s) => s.kind === 'thread' || s.kind === 'multi');
    const deconzDev = this.zigbee.want() ? this.zigbee.device() : null;
    const a = this.assigned;
    const useOf = (s) => {
      if (s === a.z2mStick) return 'zigbee2mqtt';
      if (s === a.threadStick) return 'thread';
      return s === deconzDev ? 'deconz' : null;
    };
    const ctx = { a, stack: this.cfg.stack, zigbeeOn: this._z2m() ? this.z2m.wanted : this.zigbee.want(), threadOn: this.cfg.thread };
    const stick = (s) => {
      const choice = a.choice ? a.choice(s) : 'auto';
      return {
        id: s.id, idKind: s.idKind, kind: s.kind, model: s.model, bus: s.bus, tty: s.tty, deconz: s.deconz, z2m: s.z2m || null, thread: s.thread === true,
        use: useOf(s), choice, note: stickNote(s, choice, ctx),
      };
    };
    return {
      enabled: this.zigbee.want() || this.z2m.wanted || this.cfg.ble || this.cfg.thread,
      stack: this.cfg.stack,
      sticks: this.found.sticks.map(stick)
        .concat(this.found.bluetooth.map((b) => ({ kind: 'bluetooth', model: b.model, bus: b.bus, tty: b.name, deconz: false, z2m: null, thread: false, use: null })))
        .slice(0, 8),
      // von Hand festgelegte Sticks, die gerade nicht eingesteckt sind
      missing: this.cfg.sticks.filter((e) => e.use !== 'none' && !this.found.sticks.some((s) => s.id === e.id)).slice(0, 8).map((e) => ({ id: e.id, use: e.use })),
      zigbee: { ...this.zigbee.telemetry(), stack: this.cfg.stack, firmwareUpdate: this._firmwareTelemetry(), alexa: this._alexaTelemetry(), diag: this.diag.telemetry() },
      touchlink: this.touchlink.telemetry(),
      zigbee2mqtt: this._z2m() ? this.z2m.telemetry() : null,
      ble: { ...this.ble.telemetry(), keys: this.keys.size },
      thread: { sticks: thread.length, models: thread.map((s) => s.model).slice(0, 4), otbr: this.cfg.thread, ...this.thread.telemetry() },
    };
  }

  // ─── Zigbee-Diagnose (diag/diag.js) ───────────────────────────────────
  /** Zigbee an (deCONZ gewünscht oder zigbee2mqtt)? Sonst gibt es nichts zu diagnostizieren. */
  _zigbeeWanted() { return this._z2m() ? this.z2m.wanted : this.zigbee.want(); }
  async diagnose(body) {
    if (!this._zigbeeWanted()) return null;
    return this.diag.diag({ refresh: !!(body && body.refresh === true) });
  }
  async diagWifi(body) {
    if (!this._zigbeeWanted()) return { error: 'disabled' };
    const r = await this.diag.scanWifi(!!(body && body.rescan === true));
    return r || { error: 'no_wifi', reason: 'not_measured' };
  }
  diagEvents(q) { return this._zigbeeWanted() ? this.diag.eventsQuery(q) : null; }
  channelPlan() { return this._zigbeeWanted() ? this.diag.channelPlan() : null; }
  async requestChannelChange(body) {
    if (!this._zigbeeWanted()) return { outcome: 'not_running' };
    try { return await this.diag.channelChange(body); } catch (e) { logger.warn({ err: e.message }, 'radio: channel change not started'); return { outcome: 'failed' }; }
  }
  channelStatus() { return this.diag.channelStatus(); }
  requestChannelCancel() { return this.diag.channelCancel(); }
  requestNetmap() { return this._zigbeeWanted() ? this.diag.netmap() : { outcome: 'not_running' }; }
  netmapResult() { return this.diag.netmapResult(); }

  /** Frischer Zustand für den Reiter „Funk“ (inkl. der Sensor- und Geräteliste). */
  async status() {
    await this._tick();
    return { ...this.featureTelemetry(), bleSensors: this.ble.list().slice(0, 24), zigbeeDevices: this._z2m() ? this.z2m.list().slice(0, 64) : [],
      touchlinkResult: this.touchlink.result(), zigbeeBackups: this._z2m() ? [] : this.firmware.backups() };
  }
}

module.exports = { RadioService, readHostProfile, assignSticks, planSticks, stickNote, lanInterface, START_FLAG };
