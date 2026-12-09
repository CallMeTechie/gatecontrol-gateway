'use strict';

// Funk-Sensor „wlanwache“ (WLAN-Wächter Stufe 2, docs/wlanguard.md): Ablauf im eigenen Container.
//
//   Stick wählen   USB-WLAN-Stick laut sysfs, Monitor-Modus laut `iw phy … info`
//   lauschen       Schnittstelle in den Monitor-Modus, fester Kanal, gc-wlanwache liest und zählt
//   zählen         Analyzer: Deauth/Disassoc gegen die eigenen BSSIDs, 10-s-Fenster → `deauth`
//   Kanal folgen   60 s kein Beacon der eigenen BSSIDs auf dem Kanal → Beacon des APs auf anderem Kanal
//                  oder kurzer Suchlauf über alle Kanäle → neu einstellen, `channel`
//   eigene Netze   Suchlauf: Beacons aller Kanäle, dann je Kanal die Datenframes der überwachten Geräte
//                  → die Netze, in denen sie hängen (+ gleicher Name, + weitere Netze desselben APs)
//   Watchdog       Stick weg, gc-wlanwache hängt/endet oder 2 min kein Beacon der eigenen BSSIDs →
//                  Neustart (Monitor-Modus neu), höchstens 3 Versuche → `sensor_down` (source
//                  watchdog); wieder gesund → `sensor_up`
//
// Ein-/Ausgabe über `sys` (Stick-Erkennung, iw/ip, gc-wlanwache) und `out` (Zustand, Ereignisse) – so
// lässt sich alles mit erfundenen Frames testen. `step()` läuft jede Sekunde.

const crypto = require('node:crypto');
const { Analyzer, THRESHOLDS } = require('./analyzer');
const { channelToFreq, freqToChannel, bandOf, sameRadio } = require('./radio');
const { normalizeSensor } = require('../wlanguard/config');

const T_STALL_MS = 15_000;          // keine Sekunden-Zeile von gc-wlanwache: hängt
const FOLLOW_MS = 60_000;           // so lange kein eigener Beacon auf dem Kanal → folgen
const NO_BEACON_MS = 120_000;       // so lange gar kein eigener Beacon → Watchdog
const NOSTICK_GRACE_MS = 120_000;   // eingeschaltet, aber nach dem Start kein Stick
const MAX_ATTEMPTS = 3;
const RETRY_MS = 10_000;            // zwischen den Versuchen
const PROBE_MS = 30_000;            // so lange muss ein Neustart gesund laufen
const DOWN_RETRY_MS = 60_000;       // nach sensor_down: weiter versuchen (Stick wieder eingesteckt)
const HOP_MS = 400;                 // Verweilzeit je Kanal für Beacons (Beacon-Intervall ≈ 102 ms)
const STA_MS = 5_000;               // Verweilzeit je Kanal für Datenframes der Geräte
const MAX_NETWORKS = 16;
const STICK_EVERY_MS = 5_000;

class Sensor {
  constructor({ sys, out, now = Date.now, bootId = null }) {
    Object.assign(this, { sys, out, now });
    this.bootId = bootId || crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.cfg = normalizeSensor(undefined);
    this.analyzer = new Analyzer();
    this.startedAt = now();
    this.state = 'off';
    this.since = now();
    this.stick = null;          // { phy, iface, usbId, chip, driver, external, bands, monitor, freqs }
    this.lastStick = null;
    this.phyCache = new Map();  // phy|usbId → { monitor, bands, freqs }
    this.stickAt = 0;
    this.cap = null;            // { handle, stations, startedAt }
    this.lastT = 0;
    this.lastBeacon = 0;        // eigener Beacon, gleich welcher Kanal (nach einem Start: Startzeit als Kulanz)
    this.lastBeaconReal = 0;    // wirklich empfangen (für die Probe nach einem Neustart)
    this.lastOnChannel = 0;     // eigener Beacon auf dem eingestellten Kanal
    this.otherCh = null;        // { ch, at } eigener Beacon auf einem anderen Kanal
    this.located = false;       // Kanal der eigenen BSSIDs bekannt (gehört oder gesucht)
    this.freq = null;
    this.batch = [];
    this.own = [];
    this.auto = true;
    this.networks = [];
    this.scannedAt = null;
    this.scanDone = 0;          // zuletzt erledigte Kennung cfg.scan
    this.scan = null;
    this.fail = null;           // { reason, attempts, nextAt, attemptAt, reported, since }
    this.restarts = 0;
    this.busy = false;
  }

  // ─── Einstellungen ────────────────────────────────────────────────────

  configure(raw) {
    const cfg = normalizeSensor(raw);
    const before = this.cfg;
    this.cfg = cfg;
    this.analyzer.setSensitivity(cfg.sensitivity);
    if (cfg.bssids.length) { this.auto = false; this._setOwn(cfg.bssids); }
    else {
      this.auto = true;
      this._setOwn(this.networks.filter((n) => n.devices > 0).map((n) => n.bssid));
    }
    if (before.channel !== cfg.channel && typeof cfg.channel === 'number' && this.cap) this._tune(channelToFreq(cfg.channel));
    // „Sensor neu starten“ aus dem Portal: ein ausgefallener Sensor versucht es sofort, ein laufender startet neu
    if (cfg.restart && cfg.restart !== this.restartDone) {
      this.restartDone = cfg.restart;
      if (this.fail) this.fail.nextAt = this.now();
      else if (this.cap) this._stopCapture();
    }
    if (!cfg.enabled && before.enabled) this._stopAll('off');
  }

  _setOwn(list) {
    this.own = [...new Set(list)];
    this.analyzer.setOwn(this.own);
  }

  _id() { this.seq += 1; return `ww-${this.bootId}-${this.seq}`; }

  _emit(ev) {
    const e = { id: this._id(), at: this.now(), ...ev };
    try { this.out.event(e); } catch (_e) { /* best effort */ }
    return e;
  }

  _setState(s) {
    if (this.state !== s) { this.state = s; this.since = this.now(); }
  }

  // ─── Stick ────────────────────────────────────────────────────────────

  async _pickStick() {
    const list = this.sys.sticks();
    const want = this.cfg.iface;
    const cands = want !== 'auto' ? list.filter((s) => s.iface === want) : list;
    let pick = null;
    for (const s of cands) {
      const key = `${s.phy}|${s.usbId || ''}`;
      let info = this.phyCache.get(key);
      if (!info) {
        // nur ein Ergebnis von iw merken – ein Fehler wird beim nächsten Mal erneut versucht
        try { info = this.sys.parsePhy(await this.sys.phyInfo(s.phy)); this.phyCache.set(key, info); } catch (_e) { info = { monitor: false, bands: null, freqs: [] }; }
      }
      const st = { ...s, ...info };
      if (!pick || (st.monitor && !pick.monitor)) pick = st;
      if (pick.monitor) break;
    }
    return pick;
  }

  // ─── gc-wlanwache ─────────────────────────────────────────────────────

  _stopCapture() {
    if (!this.cap) return;
    const c = this.cap;
    this.cap = null;
    try { c.handle.kill(); } catch (_e) { /* schon weg */ }
  }

  _stopAll(state) {
    this._stopCapture();
    this.scan = null;
    this._setState(state);
  }

  async _startCapture(stations = []) {
    const s = this.stick;
    if (!s || !s.iface) throw Object.assign(new Error('no stick'), { reason: 'unplugged' });
    this._stopCapture();
    try { await this.sys.monitor(s.iface); } catch (e) { throw Object.assign(new Error(`monitor: ${e.message}`), { reason: 'monitor_failed' }); }
    const freq = this.freq || this._initialFreq();
    await this._tune(freq);
    const startedAt = this.now();
    const handle = this.sys.capture(s.iface, stations);
    const cap = { handle, stations, startedAt };
    this.cap = cap;
    this.lastT = startedAt;
    handle.onLine((line) => { if (this.cap === cap) this.onLine(line); });
    handle.onExit((code) => { if (this.cap === cap) this._capExited(code); });
  }

  /** gc-wlanwache ist von selbst beendet: Code 3 = Schnittstelle weg (Stick abgezogen). */
  _capExited(code) {
    this.cap = null;
    const reason = code === 3 ? 'unplugged' : 'driver';
    if (this.fail && this.fail.attemptAt) {
      this.fail.nextAt = this.now() + RETRY_MS;
      this._afterFailedAttempt();
    } else this._failure(reason);
  }

  _initialFreq() {
    if (typeof this.cfg.channel === 'number') return channelToFreq(this.cfg.channel);
    const own = this.networks.filter((n) => this.own.includes(n.bssid) && n.channel);
    if (own.length) return channelToFreq(this._bestChannel(own.map((n) => ({ ch: n.channel, weight: 1 + (n.devices || 0), rssi: n.rssi }))));
    const freqs = (this.stick && this.stick.freqs) || [];
    return freqs.includes(2437) ? 2437 : (freqs[0] || 2437);
  }

  async _tune(freq) {
    if (!freq || !this.stick || !this.stick.iface) return;
    try {
      await this.sys.tune(this.stick.iface, freq);
      this.freq = freq;
    } catch (e) { this.tuneError = e.message; }
  }

  get channel() { return freqToChannel(this.freq); }

  // ─── Zeilen von gc-wlanwache ──────────────────────────────────────────

  onLine(line) {
    const rec = this.sys.parseLine(line);
    if (!rec) return;
    if (rec.t !== 'T') { if (rec.t !== 'E') this.batch.push(rec); return; }
    const now = this.now();
    this.lastT = now;
    const sec = Number.isInteger(rec.sec) ? rec.sec : Math.floor(now / 1000);
    const batch = this.batch;
    this.batch = [];
    const ownSet = new Set(this.own);
    for (const r of batch) {
      if (r.t === 'B') {
        if (this.scan) this._scanBeacon(r);
        if (!ownSet.has(r.bssid)) continue;
        this.analyzer.beaconSeen(r, sec);
        this.lastBeacon = now;
        this.lastBeaconReal = now;
        if (r.ch && r.ch === this.channel) { this.lastOnChannel = now; this.located = true; }
        else if (r.ch && this._supports(channelToFreq(r.ch))) this.otherCh = { ch: r.ch, at: now };
      } else if (r.t === 'D') {
        this.analyzer.deauthSeen(r, sec);
      } else if (r.t === 'S' && this.scan) {
        this._scanStation(r);
      }
    }
    for (const ev of this.analyzer.tick(sec, this.channel)) {
      const { atSec, kind, ...rest } = ev;
      this._emit({ kind, ...rest, at: atSec * 1000 });
    }
  }

  _supports(freq) {
    const f = (this.stick && this.stick.freqs) || [];
    return !!freq && (!f.length || f.includes(freq));
  }

  // ─── Suchlauf ─────────────────────────────────────────────────────────

  /** kind 'discover': eigene Netze finden; 'follow': den Kanal der eigenen BSSIDs finden. */
  async _startScan(kind) {
    const freqs = ((this.stick && this.stick.freqs) || []).filter((f) => bandOf(f));
    if (!freqs.length) return;
    this.scan = { kind, phase: 'beacons', queue: freqs.slice(), until: 0, seen: new Map(), stations: new Map(), from: this.freq, startedAt: this.now() };
    this._setState('scanning');
    if (!this.cap) return;
    await this._nextHop();
  }

  async _nextHop() {
    const sc = this.scan;
    if (!sc) return;
    const f = sc.queue.shift();
    if (f == null) {
      if (sc.phase === 'beacons' && sc.kind === 'discover' && this.cfg.stations.length) {
        // Phase 2: je Kanal mit Netzen die Datenframes der überwachten Geräte
        const chans = [...new Set([...sc.seen.values()].map((b) => channelToFreq(b.ch)).filter((x) => x && this._supports(x)))];
        if (chans.length) {
          sc.phase = 'stations';
          sc.queue = chans;
          await this._startCapture(this.cfg.stations).catch((e) => { this.scanError = e.message; });
          return this._nextHop();
        }
      }
      return this._finishScan();
    }
    await this._tune(f);
    sc.until = this.now() + (sc.phase === 'stations' ? STA_MS : HOP_MS);
  }

  _scanBeacon(r) {
    const cur = this.scan.seen.get(r.bssid);
    if (!cur || (r.rssi != null && (cur.rssi == null || r.rssi > cur.rssi))) {
      this.scan.seen.set(r.bssid, { bssid: r.bssid, ssid: r.ssid || (cur && cur.ssid) || null, ch: r.ch || (cur && cur.ch), freq: r.freq, rssi: r.rssi });
    }
  }

  _scanStation(r) {
    if (!this.cfg.stations.includes(r.sta)) return;
    const set = this.scan.stations.get(r.bssid) || new Set();
    set.add(r.sta);
    this.scan.stations.set(r.bssid, set);
  }

  _bestChannel(list) {
    const by = new Map();
    for (const x of list) {
      if (!x.ch) continue;
      const c = by.get(x.ch) || { ch: x.ch, weight: 0, rssi: -200 };
      c.weight += x.weight || 1;
      c.rssi = Math.max(c.rssi, x.rssi == null ? -200 : x.rssi);
      by.set(x.ch, c);
    }
    const best = [...by.values()].sort((a, b) => b.weight - a.weight || b.rssi - a.rssi)[0];
    return best ? best.ch : null;
  }

  async _finishScan() {
    const sc = this.scan;
    this.scan = null;
    const from = freqToChannel(sc.from);
    if (sc.kind === 'discover') {
      this.networks = this._networksFrom(sc);
      this.scannedAt = this.now();
      if (this.auto) this._setOwn(this.networks.filter((n) => n.devices > 0).map((n) => n.bssid));
    }
    let target = sc.from;
    if (typeof this.cfg.channel === 'number') target = channelToFreq(this.cfg.channel);
    else {
      const own = [...sc.seen.values()].filter((b) => this.own.includes(b.bssid));
      const weight = (b) => 1 + ((sc.stations.get(b.bssid) || new Set()).size);
      const ch = this._bestChannel(own.map((b) => ({ ch: b.ch, weight: weight(b), rssi: b.rssi })));
      if (ch && this._supports(channelToFreq(ch))) target = channelToFreq(ch);
    }
    if (sc.phase === 'stations' || !this.cap) {
      this.freq = target;
      try { await this._startCapture([]); } catch (e) { this._failure(e.reason || 'driver'); }
    } else await this._tune(target);
    const to = freqToChannel(this.freq);
    if (from && to && from !== to) this._emit({ kind: 'channel', from, to });
    // der neue Kanal gilt als frisch: Folgen und Watchdog zählen ab jetzt
    const now = this.now();
    this.lastOnChannel = now;
    if (this.own.some((b) => sc.seen.has(b))) this.lastBeacon = now;
    this.otherCh = null;
    this.located = true;
    this._setState(this.fail && this.fail.reported ? 'down' : 'running');
  }

  /** Eigene Netze: mit überwachten Geräten, dazu gleicher Name und weitere Netze desselben APs. */
  _networksFrom(sc) {
    const seen = [...sc.seen.values()];
    const base = new Set([...sc.stations.keys()]);
    for (const b of base) if (!sc.seen.has(b)) seen.push({ bssid: b, ssid: null, ch: null, freq: null, rssi: null });
    const names = new Set(seen.filter((b) => base.has(b.bssid) && b.ssid).map((b) => b.ssid));
    const own = seen.filter((b) => base.has(b.bssid) || (b.ssid && names.has(b.ssid)) || [...base].some((x) => sameRadio(x, b.bssid)));
    return own.map((b) => ({
      bssid: b.bssid, ssid: b.ssid || null, band: bandOf(b.freq || channelToFreq(b.ch)), channel: b.ch || null, rssi: b.rssi,
      devices: (sc.stations.get(b.bssid) || new Set()).size,
    })).sort((a, b) => b.devices - a.devices || (b.rssi || -200) - (a.rssi || -200)).slice(0, MAX_NETWORKS);
  }

  // ─── Watchdog ─────────────────────────────────────────────────────────

  _failure(reason) {
    const now = this.now();
    this._stopCapture();
    this.scan = null;
    if (!this.fail) this.fail = { reason, attempts: 0, nextAt: now, attemptAt: 0, reported: false, since: now };
    else if (!this.fail.reported) this.fail.reason = reason;
    if (this.state !== 'down') this._setState('starting');
  }

  async _attempt() {
    const f = this.fail;
    const now = this.now();
    if (now < f.nextAt) return;
    f.attempts += 1;
    this.restarts = f.attempts;
    f.attemptAt = now;
    f.nextAt = now + PROBE_MS;
    try {
      if (!this.stick) throw Object.assign(new Error('no stick'), { reason: 'unplugged' });
      this.freq = this.freq || this._initialFreq();
      await this._startCapture([]);
      this.lastBeacon = now;
      this.lastOnChannel = now;
    } catch (e) {
      f.reason = f.reported ? f.reason : (e.reason || f.reason);
      f.nextAt = now + RETRY_MS;
      this._afterFailedAttempt();
    }
  }

  _afterFailedAttempt() {
    const f = this.fail;
    if (f.attempts >= MAX_ATTEMPTS && !f.reported) {
      f.reported = true;
      f.nextAt = this.now() + DOWN_RETRY_MS;
      this._setState('down');
      this._emit({ kind: 'sensor_down', source: 'watchdog', reason: f.reason });
    } else if (f.reported) f.nextAt = this.now() + DOWN_RETRY_MS;
  }

  /** Läuft der Neustart gesund? (Sekunden-Zeilen, und mit eigenen BSSIDs auch ein Beacon) */
  _probe() {
    const f = this.fail;
    const now = this.now();
    if (!f.attemptAt || !this.cap) return;
    const tOk = this.lastT > f.attemptAt && now - this.lastT < T_STALL_MS;
    const bOk = !this.own.length || this.lastBeaconReal > f.attemptAt;
    if (tOk && bOk) {
      if (f.reported) this._emit({ kind: 'sensor_up', source: 'watchdog' });
      this.fail = null;
      this.restarts = 0;
      this._setState('running');
      return;
    }
    if (now - f.attemptAt >= PROBE_MS) {
      this._stopCapture();
      f.nextAt = now + RETRY_MS;
      this._afterFailedAttempt();
    }
  }

  // ─── Takt (jede Sekunde) ──────────────────────────────────────────────

  async step() {
    if (this.busy) return;
    this.busy = true;
    try { await this._step(); } finally { this.busy = false; }
  }

  async _step() {
    const now = this.now();
    if (now - this.stickAt >= STICK_EVERY_MS) {
      this.stickAt = now;
      const prev = this.stick;
      this.stick = await this._pickStick();
      if (this.stick) this.lastStick = this.stick;
      if (prev && this.stick && prev.iface !== this.stick.iface) this._stopCapture();
    }
    if (!this.cfg.enabled) {
      if (this.cap || this.scan) this._stopAll('off');
      this._setState('off');
      // ausgeschaltet, während „ausgefallen“ gemeldet war: der Alarm des Sensors endet
      if (this.fail && this.fail.reported) this._emit({ kind: 'sensor_up', source: 'watchdog', reason: 'off' });
      this.fail = null;
      this.restarts = 0;
      return;
    }
    if (!this.stick) {
      if (this.cap) this._failure('unplugged');
      else if (!this.fail && (this.lastStick || now - this.startedAt >= NOSTICK_GRACE_MS)) this._failure('unplugged');
      if (!this.fail) { this._setState('nostick'); return; }
    } else if (!this.stick.monitor) {
      this._stopAll('unsuitable');
      this.fail = null;
      return;
    }
    if (this.fail) {
      if (this.cap) this._probe(); else await this._attempt();
      return;
    }
    if (!this.cap) {
      this._setState('starting');
      try {
        await this._startCapture([]);
        const t = this.now();
        this.lastBeacon = t;
        this.lastOnChannel = t;
        this._setState('running');
      } catch (e) { this._failure(e.reason || 'driver'); }
      return;
    }
    if (now - this.lastT >= T_STALL_MS) { this._failure('driver'); return; }
    if (this.scan) {
      if (now >= this.scan.until) await this._nextHop();
      return;
    }
    // Suchlauf auf Wunsch (Portal „Neu suchen“) oder automatisch, solange die eigenen Netze unbekannt sind
    if (this.cfg.scan && this.cfg.scan !== this.scanDone) { this.scanDone = this.cfg.scan; await this._startScan('discover'); return; }
    if (this.auto && !this.own.length && !this.scannedAt && this.cfg.stations.length) { await this._startScan('discover'); return; }
    if (!this.own.length) return;
    // Kanal der eigenen BSSIDs noch unbekannt (Start, „folgen“): kurz alle Kanäle absuchen
    if (this.cfg.channel === 'follow' && !this.located && now - this.since >= 3_000) { this.located = true; await this._startScan('follow'); return; }
    if (now - this.lastBeacon >= NO_BEACON_MS) { this._failure('no_beacons'); return; }
    if (this.cfg.channel === 'follow' && now - this.lastOnChannel >= FOLLOW_MS) {
      if (this.otherCh && now - this.otherCh.at < 10_000) {
        const from = this.channel;
        await this._tune(channelToFreq(this.otherCh.ch));
        this.lastOnChannel = now;
        if (from && this.channel && from !== this.channel) this._emit({ kind: 'channel', from, to: this.channel });
        this.otherCh = null;
      } else {
        this.lastOnChannel = now;
        await this._startScan('follow');
      }
    }
  }

  // ─── Zustand ──────────────────────────────────────────────────────────

  snapshot() {
    const s = this.stick || null;
    const th = THRESHOLDS[this.analyzer.sensitivity];
    const stick = (x) => (x ? { chip: x.chip, usbId: x.usbId || null, driver: x.driver || null, external: !!x.external, bands: x.bands || null, monitor: !!x.monitor, iface: x.iface || null, phy: x.phy } : null);
    return {
      v: 1,
      at: this.now(),
      enabled: this.cfg.enabled,
      state: this.state,
      since: this.since,
      stick: stick(s),
      lastStick: s ? null : stick(this.lastStick),
      lastSeen: this.lastT || null,
      restarts: this.restarts,
      reason: this.fail ? this.fail.reason : null,
      channel: this.channel,
      freq: this.freq,
      follow: this.cfg.channel === 'follow',
      own: this.own.slice(),
      auto: this.auto,
      networks: this.networks.slice(),
      scannedAt: this.scannedAt,
      scanning: !!this.scan,
      scanDone: this.scanDone,
      flooding: this.analyzer.flooding(),
      deauthHour: this.analyzer.lastHour(),
      sensitivity: this.analyzer.sensitivity,
      threshold: { frames: th.frames, broadcast: th.broadcast, windowSec: 10 },
    };
  }
}

module.exports = { Sensor, T_STALL_MS, FOLLOW_MS, NO_BEACON_MS, NOSTICK_GRACE_MS, MAX_ATTEMPTS, RETRY_MS, PROBE_MS, DOWN_RETRY_MS, HOP_MS, STA_MS };
