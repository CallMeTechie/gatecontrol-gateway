'use strict';

// Touchlink (docs/radio.md „Touchlink“, Capability radio-touchlink): eine Lampe
// aus einem anderen Zigbee-Netz (Hue-Bridge, IKEA-Gateway …) suchen, blinken
// lassen und auf Werkseinstellung zurücksetzen – danach öffnet das Gateway das
// eigene Netz von selbst 60 s zum Anlernen.
//
//   deCONZ:      POST /api/<key>/touchlink/scan, GET …/touchlink/scan,
//                POST …/touchlink/<id>/identify, POST …/touchlink/<id>/reset
//   zigbee2mqtt: bridge/request/touchlink/scan | identify | factory_reset
//                ({ ieee_address, channel }), Antwort unter bridge/response/…
//
// Touchlink hat absichtlich eine sehr kurze Reichweite (≈ 50 cm). Es läuft
// immer nur eine Aktion; während eines Firmware-Updates gar keine. Die Treffer
// sind Funk von irgendwem: Adresse, Kanal und Signal werden geprüft, mehr als
// 16 nicht behalten. Hersteller und Modell gibt es nur, wenn die Lampe schon im
// eigenen Netz ist (oder der Hersteller an der Adresse sicher erkennbar ist).

const logger = require('../logger');

const MAX_RESULTS = 16;
const RESULT_MS = 30 * 60_000;         // Treffer gelten 30 Min. (danach neu suchen)
const SCAN_WAIT_MS = 3_000;            // deCONZ: erst nach dieser Zeit nach dem Ergebnis fragen
const SCAN_POLL_MS = 2_000;
const SCAN_MAX_MS = 60_000;
const Z2M_SCAN_MS = 120_000;           // zigbee2mqtt sucht alle Kanäle ab – das dauert
const Z2M_ACTION_MS = 60_000;
const DECONZ_SETTLE_MS = 8_000;        // deCONZ verlässt für Touchlink kurz das eigene Netz
const PAIR_SECONDS = 60;
const PAIR_TRIES = 3;
const PAIR_RETRY_MS = 5_000;
const IEEE_HEX_RE = /^0x[0-9a-f]{16}$/;
// Hersteller, die an der Adresse (OUI) sicher zu erkennen sind
const OUI = { '00:17:88': 'Philips', '84:18:26': 'OSRAM', 'f0:d1:b8': 'LEDVANCE' };

const realSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

/** „0x0017880102030405“ → „00:17:88:01:02:03:04:05“ oder null. */
function macOfHex(v) {
  const s = String(v || '').toLowerCase();
  if (!IEEE_HEX_RE.test(s)) return null;
  return s.slice(2).match(/../g).join(':');
}

/** RSSI (dBm) → strong | medium | weak (Touchlink-Antworten kommen nur aus nächster Nähe). */
function signalOf(rssi) {
  if (!Number.isFinite(rssi)) return null;
  if (rssi >= -60) return 'strong';
  if (rssi >= -75) return 'medium';
  return 'weak';
}

const chan = (v) => (Number.isInteger(v) && v >= 11 && v <= 26 ? v : null);

class Touchlink {
  /**
   * @param {object} o
   * @param {() => 'deconz'|'zigbee2mqtt'} o.stack
   * @param {object} o.zigbee   Zigbee (deCONZ)
   * @param {object} o.z2m      Zigbee2Mqtt
   * @param {object} o.client   deCONZ-REST-Client
   * @param {() => boolean} o.locked  läuft ein Firmware-Update?
   * @param {() => void} [o.kick]  nach dem Anlernen öfter fragen
   */
  constructor({ stack, zigbee, z2m, client, locked = () => false, kick = () => {}, now = Date.now, sleep = realSleep }) {
    Object.assign(this, { stackFn: stack, zigbee, z2m, client, locked, kick, now, sleep });
    this.state = 'idle';         // idle | scanning | identifying | resetting
    this.results = [];           // [{ ieee, channel, rssi, signal, panId, factoryNew, own, manufacturer, model, name, ref }]
    this.scannedAt = 0;
    this.last = null;            // { action, ieee, ok, at, error? }
    this.error = null;           // { code, at }
    this.running = null;         // Promise der laufenden Aktion (Tests)
  }

  _stack() { return this.stackFn() === 'zigbee2mqtt' ? 'zigbee2mqtt' : 'deconz'; }

  /** Kann jetzt eine Aktion starten? null = ja, sonst der Grund (not_running | key_needed | busy | firmware_update). */
  async _ready() {
    if (this.locked()) return 'firmware_update';
    if (this.state !== 'idle') return 'busy';
    if (this._stack() === 'zigbee2mqtt') return this.z2m.running() ? null : 'not_running';
    if (!this.zigbee.reachable) return 'not_running';
    if (!await this.zigbee._ensureKey(true)) return 'key_needed';
    return null;
  }

  _own() {
    const own = new Map();
    if (this._stack() === 'zigbee2mqtt') {
      for (const d of this.z2m.devices.values()) own.set(d.mac, { name: d.name, model: d.model, manufacturer: d.vendor });
      return { devices: own, panId: this.z2m.info ? this.z2m.info.panId : null };
    }
    for (const d of this.zigbee.devices.values()) own.set(d.mac, { name: d.name, model: d.model, manufacturer: d.manufacturer });
    return { devices: own, panId: this.zigbee.info ? this.zigbee.info.panid : null };
  }

  /** Rohe Treffer → geprüfte, sortierte Liste (stärkstes Signal zuerst). */
  _normalize(raw) {
    const { devices, panId } = this._own();
    const out = [];
    const seen = new Set();
    for (const r of raw) {
      const ieee = macOfHex(r.address);
      const channel = chan(r.channel);
      if (!ieee || !channel || seen.has(ieee)) continue;
      seen.add(ieee);
      const rssi = Number.isFinite(r.rssi) && r.rssi >= -127 && r.rssi <= 20 ? Math.round(r.rssi) : null;
      const pan = Number.isInteger(r.panid) && r.panid >= 0 && r.panid <= 0xffff ? r.panid : null;
      const known = devices.get(ieee);
      out.push({
        ieee, channel, rssi, signal: signalOf(rssi), panId: pan,
        factoryNew: typeof r.factorynew === 'boolean' ? r.factorynew : null,
        own: !!known || (pan !== null && panId !== null && pan === panId),
        manufacturer: (known && known.manufacturer) || OUI[ieee.slice(0, 8)] || null,
        model: (known && known.model) || null,
        name: (known && known.name) || null,
        ref: r.ref,
      });
    }
    out.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
    return out.slice(0, MAX_RESULTS);
  }

  _fresh() {
    if (this.scannedAt && this.now() - this.scannedAt > RESULT_MS) { this.results = []; this.scannedAt = 0; }
    return this.results;
  }

  _run(action, ieee, fn) {
    this.state = action === 'scan' ? 'scanning' : (action === 'identify' ? 'identifying' : 'resetting');
    this.error = null;
    this.running = (async () => {
      try {
        await fn();
        if (action !== 'scan') this.last = { action, ieee, ok: true, at: new Date(this.now()).toISOString() };
      } catch (e) {
        const code = String((e && e.code) || 'failed').replace(/[^a-z0-9_]/gi, '_').slice(0, 32);
        this.error = { code, at: new Date(this.now()).toISOString() };
        if (action !== 'scan') this.last = { action, ieee, ok: false, at: new Date(this.now()).toISOString(), error: code };
        logger.warn({ action, code }, 'radio: touchlink failed');
      } finally {
        this.state = 'idle';
      }
    })();
    return 'accepted';
  }

  // ─── Suchen ───────────────────────────────────────────────────────────
  /** „Suchen“: 'accepted' | 'busy' | 'not_running' | 'key_needed' | 'firmware_update'. */
  async scan() {
    const why = await this._ready();
    if (why) return why;
    logger.info({ stack: this._stack() }, 'radio: touchlink scan');
    return this._run('scan', null, async () => {
      const raw = this._stack() === 'zigbee2mqtt' ? await this._scanZ2m() : await this._scanDeconz();
      this.results = this._normalize(raw);
      this.scannedAt = this.now();
      logger.info({ found: this.results.length }, 'radio: touchlink scan finished');
    });
  }

  async _scanDeconz() {
    const key = this.zigbee.key;
    try { await this.client.touchlinkScan(key); } catch (e) { throw e.code === 'http_503' ? Object.assign(new Error('deCONZ busy'), { code: 'busy' }) : e; }
    const end = this.now() + SCAN_MAX_MS;
    await this.sleep(SCAN_WAIT_MS);
    for (;;) {
      const r = await this.client.touchlinkResult(key);
      if (r && r.scanstate === 'idle') {
        const res = r.result && typeof r.result === 'object' && !Array.isArray(r.result) ? r.result : {};
        return Object.entries(res).slice(0, 64).filter(([id]) => /^[A-Za-z0-9]{1,16}$/.test(id))
          .map(([id, v]) => ({ ...(v && typeof v === 'object' ? v : {}), ref: id }));
      }
      if (this.now() >= end) throw Object.assign(new Error('scan timeout'), { code: 'timeout' });
      await this.sleep(SCAN_POLL_MS);
    }
  }

  async _scanZ2m() {
    const j = await this.z2m.request('touchlink/scan', {}, Z2M_SCAN_MS);
    if (!j || j.status !== 'ok') throw Object.assign(new Error('scan failed'), { code: 'z2m_error' });
    const found = j.data && Array.isArray(j.data.found) ? j.data.found.slice(0, 64) : [];
    return found.map((f) => ({ address: f && f.ieee_address, channel: f && f.channel, ref: null }));
  }

  // ─── Blinken lassen / Zurücksetzen ────────────────────────────────────
  _find(ieee) {
    const id = String(ieee || '').toLowerCase();
    const mac = macOfHex(id) || (/^([0-9a-f]{2}:){7}[0-9a-f]{2}$/.test(id) ? id : null);
    return mac ? this._fresh().find((r) => r.ieee === mac) || null : null;
  }

  /** „Blinken lassen“: 'accepted' | 'not_found' | 'busy' | 'not_running' | 'key_needed' | 'firmware_update'. */
  async identify(ieee) {
    const t = this._find(ieee);
    if (!t) return 'not_found';
    const why = await this._ready();
    if (why) return why;
    return this._run('identify', t.ieee, async () => {
      if (this._stack() === 'zigbee2mqtt') {
        const j = await this.z2m.request('touchlink/identify', { ieee_address: '0x' + t.ieee.replace(/:/g, ''), channel: t.channel }, Z2M_ACTION_MS);
        if (!j || j.status !== 'ok') throw Object.assign(new Error('identify failed'), { code: 'z2m_error' });
      } else {
        await this.client.touchlinkIdentify(this.zigbee.key, t.ref);
        await this.sleep(DECONZ_SETTLE_MS);
      }
    });
  }

  /** „Zurücksetzen“ – danach Anlernen 60 s: 'accepted' | 'not_found' | 'busy' | 'not_running' | 'key_needed' | 'firmware_update'. */
  async reset(ieee) {
    const t = this._find(ieee);
    if (!t) return 'not_found';
    const why = await this._ready();
    if (why) return why;
    logger.info({ manufacturer: t.manufacturer, channel: t.channel }, 'radio: touchlink factory reset');
    return this._run('reset', t.ieee, async () => {
      if (this._stack() === 'zigbee2mqtt') {
        const j = await this.z2m.request('touchlink/factory_reset', { ieee_address: '0x' + t.ieee.replace(/:/g, ''), channel: t.channel }, Z2M_ACTION_MS);
        if (!j || j.status !== 'ok') throw Object.assign(new Error('reset failed'), { code: 'reset_failed' });
      } else {
        await this.client.touchlinkReset(this.zigbee.key, t.ref);
        await this.sleep(DECONZ_SETTLE_MS);
      }
      // die Lampe ist zurückgesetzt und sucht ein Netz: eigenes Netz 60 s öffnen
      this.results = this.results.filter((r) => r.ieee !== t.ieee);
      let r = 'failed';
      for (let i = 0; i < PAIR_TRIES; i++) {
        try {
          r = this._stack() === 'zigbee2mqtt' ? await this.z2m.pair(PAIR_SECONDS) : await this.zigbee.pair(PAIR_SECONDS);
        } catch (e) { r = 'failed'; logger.debug({ err: e.message }, 'radio: pairing after touchlink not yet possible'); }
        if (r === 'accepted') break;
        await this.sleep(PAIR_RETRY_MS);
      }
      if (r !== 'accepted') throw Object.assign(new Error('pairing not started'), { code: 'pair_failed' });
      this.kick();
    });
  }

  // ─── Zustand ──────────────────────────────────────────────────────────
  /** Für POST /api/radio/zigbee/touchlink/result und /api/radio/status. */
  result() {
    return {
      state: this.state,
      scannedAt: this.scannedAt ? new Date(this.scannedAt).toISOString() : null,
      results: this._fresh().map(({ ref, ...r }) => ({ ...r })), // eslint-disable-line no-unused-vars
      last: this.last ? { ...this.last } : null,
      error: this.error ? { ...this.error } : null,
    };
  }

  /** Klein für den Heartbeat: Zustand und Anzahl. */
  telemetry() {
    const r = this._fresh();
    return {
      state: this.state,
      found: r.length,
      foreign: r.filter((x) => !x.own).length,
      scannedAt: this.scannedAt ? new Date(this.scannedAt).toISOString() : null,
      last: this.last ? { ...this.last } : null,
      error: this.error ? { ...this.error } : null,
    };
  }
}

module.exports = { Touchlink, signalOf, macOfHex, OUI };
