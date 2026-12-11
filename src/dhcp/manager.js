'use strict';

// DHCP-Rolle (Schritt 3 „DHCP einfach“) – die Seite im Gateway-Container (docs/dhcp.md; Vertrag im
// Server docs/feature-home-dhcp.md). Standardmäßig aus: ohne `features.dhcp` im Config-Pull schreibt
// dieses Modul nichts und Kea bleibt aus.
//
//   apply(features.dhcp)   prüfen (config.js), gegen das Netz halten, wie dieses Gateway es sieht,
//                          Kea-Konfiguration und Wunsch (want.json) für den Dienst dhcp schreiben
//   tick (10 s)            Zustand und Leases des Dienstes lesen, Ereignisse übernehmen, alle 5 Min.
//                          die feste Adresse prüfen (solange die Rolle an ist)
//   Berichte               POST /api/v1/gateway/dhcp { events, leases } – gepuffert in /state/dhcp.json
//   telemetry()            telemetry.dhcp im Heartbeat
//
// Nur mit fester Adresse: Ist die Rolle noch aus und bezieht dieses Gateway seine Adresse per DHCP
// (oder läuft ein DHCP-Client), schaltet es die Rolle NICHT ein (problem 'no_static'). Wird die Adresse
// später dynamisch, läuft Kea weiter (abschalten wäre schlimmer) – es kommt eine Warnung.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const logger = require('../logger');
const { readJson, writeJson } = require('../features/persist');
const { loop } = require('../features/status');
const C = require('./config');
const { broadcastOf } = require('../platform/probes');

const REPORT_PATH = '/api/v1/gateway/dhcp';
const STATE_FILE = 'dhcp.json';
const START_FLAG = 'dhcp-start';
const TICK_MS = 10_000;
const ADDRESS_EVERY_MS = 5 * 60_000;
const SERVICE_FRESH_MS = 30_000;
const LEASES_MIN_GAP_MS = 60_000;
const LEASES_MAX_GAP_MS = 15 * 60_000;
const FLAG_GAP_MS = 10 * 60_000;
const MAX_QUEUE = 200;
const MAX_BATCH = 50;
const MAX_SEEN = 400;

class DhcpManager {
  /**
   * dir: /gc-dhcp (Volume dhcp-data) · lan() → { iface, lanIp, cidr } · homeRouter() → IPv4
   * macOf(iface) → MAC · addressCheck() → Promise<{ ok, mode, reason, evidence }> (src/platform/address.js)
   */
  constructor({ reporter, stateDir = null, dir = process.env.GC_DHCP_DIR || '/gc-dhcp', lan, homeRouter = () => null, macOf = () => null,
    addressCheck = null, now = Date.now, bootId = null, fsx = fs }) {
    Object.assign(this, { reporter, stateDir, dir, lan, homeRouter, macOf, addressCheck, now, fsx });
    this.bootId = bootId || crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.cfg = C.normalizeDhcp(undefined);
    this.problem = null;
    this.written = { gen: 0, mode: 'off', hash: null };
    this.address = null;
    this.addressAt = 0;
    this.service = { state: null, leases: null, kind: 'missing' };
    this.flagAt = 0;
    this.leasesSent = { hash: null, at: 0 };
    const s = (stateDir && readJson(stateDir, STATE_FILE)) || {};
    this.queue = Array.isArray(s.queue) ? s.queue.filter((e) => e && typeof e.id === 'string').slice(-MAX_QUEUE) : [];
    this.seen = new Set(Array.isArray(s.seen) ? s.seen.filter((x) => typeof x === 'string').slice(-MAX_SEEN) : []);
    this.loop = loop(() => this.tick(), () => TICK_MS);
  }

  _save() {
    if (this.stateDir) writeJson(this.stateDir, STATE_FILE, { queue: this.queue, seen: [...this.seen].slice(-MAX_SEEN) });
  }

  _event(kind, data = {}) {
    this.seq += 1;
    this.queue.push({ id: `gw-${this.bootId}-${this.seq}`, kind, at: this.now(), ...data });
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    logger.info({ kind }, 'dhcp: event');
    this._save();
  }

  _file(name) { return path.join(this.dir, name); }

  _writeFile(name, text) {
    const file = this._file(name);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      this.fsx.writeFileSync(tmp, text, { mode: 0o600 });
      this.fsx.renameSync(tmp, file);
      return true;
    } catch (err) {
      logger.debug({ err: err.message }, 'dhcp: write failed');
      try { this.fsx.unlinkSync(tmp); } catch (_e) { /* nicht angelegt */ }
      return false;
    }
  }

  _readService(name) {
    try {
      const file = this._file(name);
      const st = this.fsx.statSync(file);
      if (st.size > 8 * 1024 * 1024) return null;
      const v = JSON.parse(this.fsx.readFileSync(file, 'utf8'));
      return v && typeof v === 'object' ? v : null;
    } catch (_e) { return null; }
  }

  _currentWantMode() {
    const w = this._readService('want.json');
    return w && ['prepare', 'on'].includes(w.mode) ? w.mode : 'off';
  }

  async _checkAddress(force = false) {
    if (!this.addressCheck) return this.address;
    if (!force && this.address && this.now() - this.addressAt < ADDRESS_EVERY_MS) return this.address;
    try {
      const r = await this.addressCheck();
      const was = this.address;
      this.address = { ok: r.ok === true ? true : (r.ok === false ? false : null), mode: r.mode || 'unknown', reason: r.reason || null, evidence: Array.isArray(r.evidence) ? r.evidence.slice(0, 6) : [], at: this.now() };
      this.addressAt = this.now();
      // Rolle an, aber die Adresse ist (jetzt) nicht fest: einmal warnen
      if (this.cfg.mode !== 'off' && this.address.ok === false && !(was && was.ok === false)) this._event('no_static', { mode: this.address.mode });
    } catch (err) { logger.debug({ err: err.message }, 'dhcp: address check failed'); }
    return this.address;
  }

  // ─── Einstellungen ──────────────────────────────────────────────────
  /** Neue `features.dhcp` (roh). Nacheinander; Fehler werden gemeldet, nie geworfen. */
  apply(raw) {
    const run = (this.chain || Promise.resolve()).then(() => this._apply(raw), () => this._apply(raw));
    this.chain = run.catch((err) => { this.problem = 'error'; logger.warn({ err: err.message }, 'dhcp: apply failed'); });
    return this.chain;
  }

  async _apply(raw) {
    const cfg = C.normalizeDhcp(raw);
    this.cfg = cfg;
    if (cfg.mode === 'off') {
      this.problem = cfg.problem;
      if (cfg.problem) logger.warn({ problem: cfg.problem }, 'dhcp: settings refused');
      // nur wenn der Dienst schon etwas bekommen hat: Kea stoppen
      if (this._currentWantMode() !== 'off') this._writeWant('off', 0, null);
      this.written = { gen: 0, mode: 'off', hash: null };
      return;
    }
    const lan = this.lan();
    const lanProblem = C.checkLan(cfg, lan, this.homeRouter());
    if (lanProblem) {
      this.problem = lanProblem;
      logger.warn({ problem: lanProblem }, 'dhcp: settings do not match this network');
      return;
    }
    const active = this._currentWantMode() !== 'off';
    if (!active) {
      // neu einschalten nur mit fester Adresse
      const a = await this._checkAddress(true);
      if (!a || a.ok !== true) {
        this.problem = 'no_static';
        this._event('refused', { problem: 'no_static', mode: a ? a.mode : 'unknown' });
        return;
      }
    }
    const kea = C.buildKea(cfg, { iface: lan.iface, leaseFile: this._file('leases/kea-leases4.csv') });
    const text = JSON.stringify(kea, null, 1);
    const mac = this.macOf(lan.iface);
    const net = { iface: lan.iface, lanIp: lan.lanIp, cidr: lan.cidr, mac, bcast: broadcastOf(lan.cidr), router: cfg.router };
    const hash = crypto.createHash('sha256').update(text).update(JSON.stringify(net)).update(cfg.mode).digest('hex');
    if (hash === this.written.hash) { this.problem = this.written.ok === false ? 'no_volume' : null; return; }
    const ok = this._writeFile('kea-dhcp4.json', text) && this._writeWant(cfg.mode, cfg.gen, net);
    this.written = { gen: cfg.gen, mode: cfg.mode, hash: ok ? hash : null, ok };
    this.problem = ok ? null : 'no_volume';
    if (!ok) logger.warn('dhcp: /gc-dhcp not writable — the dhcp service volume is missing in the compose file');
    else logger.info({ mode: cfg.mode, gen: cfg.gen, pools: cfg.pools.length, reservations: cfg.reservations.length }, 'dhcp: settings written');
    this._askHost();
    await this.tick();
  }

  _writeWant(mode, gen, net) {
    return this._writeFile('want.json', JSON.stringify({ v: 1, mode, gen, net, at: this.now() }));
  }

  /** Pi-Image: den Host bitten, den Dienst dhcp anzulegen (gatecontrol-dhcp.path), wenn er fehlt. */
  _askHost() {
    if (!this.stateDir || this.service.kind === 'ready' || this.now() - this.flagAt < FLAG_GAP_MS) return;
    this.flagAt = this.now();
    try { this.fsx.writeFileSync(path.join(this.stateDir, START_FLAG), String(this.now())); } catch (err) { logger.debug({ err: err.message }, 'dhcp: start flag not written'); }
  }

  // ─── Takt ───────────────────────────────────────────────────────────
  async tick() {
    const st = this._readService('state.json');
    let kind = 'missing';
    if (st && Number.isFinite(st.at)) kind = this.now() - st.at <= SERVICE_FRESH_MS ? 'ready' : 'stale';
    if (this.written.ok === false) kind = 'no_volume';
    this.service = { state: st, leases: this._readService('leases.json'), kind };
    if (kind !== 'ready' && this.cfg.mode !== 'off') this._askHost();
    // Ereignisse des Dienstes übernehmen (jede id einmal)
    if (st && Array.isArray(st.events)) {
      let added = false;
      for (const e of st.events) {
        if (!e || typeof e.id !== 'string' || this.seen.has(e.id)) continue;
        this.seen.add(e.id);
        this.queue.push(e);
        added = true;
      }
      if (added) {
        while (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
        if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
        this._save();
      }
    }
    if (this.cfg.mode !== 'off') await this._checkAddress(false);
    try { await this._flush(); } catch (err) { logger.debug({ err: err.message }, 'dhcp: report not delivered yet'); }
  }

  _leasesPayload() {
    const l = this.service.leases;
    if (!l || !Array.isArray(l.list)) return null;
    const list = l.list.slice(0, 1024).map((x) => ({ ip: x.ip, mac: x.mac, hostname: x.hostname || null, expires: x.expires || null, cltt: x.cltt || null }));
    const hash = crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex');
    const gap = this.now() - this.leasesSent.at;
    if (hash === this.leasesSent.hash ? gap < LEASES_MAX_GAP_MS : gap < LEASES_MIN_GAP_MS) return null;
    return { hash, body: { at: l.at || this.now(), startedAt: l.startedAt || null, list } };
  }

  async _flush() {
    const leases = this.cfg.mode !== 'off' ? this._leasesPayload() : null;
    if (!this.queue.length && !leases) return;
    let first = true;
    do {
      const batch = this.queue.slice(0, MAX_BATCH);
      const body = { events: batch };
      if (first && leases) body.leases = leases.body;
      const res = await this.reporter.post(REPORT_PATH, body);
      if (res.ok || res.status === 400 || res.status === 404) {
        if (!res.ok) logger.warn({ status: res.status }, 'dhcp: report refused, events dropped');
        this.queue.splice(0, batch.length);
        if (first && leases) this.leasesSent = { hash: leases.hash, at: this.now() };
        this._save();
      } else {
        throw new Error(`report failed${res.status ? `: HTTP ${res.status}` : `: ${res.error}`}`);
      }
      first = false;
    } while (this.queue.length);
  }

  /** Läuft unser eigener Kea? (Selbsttest: Port 67 ist dann von uns belegt.) */
  ownKea() {
    const st = this.service.state;
    return !!(st && this.service.kind === 'ready' && st.kea && st.kea.running);
  }

  /** Feste Adresse prüfen (Selbsttest „Erneut prüfen“ setzt das Ergebnis hier mit). */
  setAddress(r) {
    if (!r) return;
    this.address = { ok: r.ok === true ? true : (r.ok === false ? false : null), mode: r.mode || 'unknown', reason: r.reason || null, evidence: Array.isArray(r.evidence) ? r.evidence.slice(0, 6) : [], at: this.now() };
    this.addressAt = this.now();
  }

  /** Takt starten: liest den Dienst auch bei ausgeschalteter Rolle (Anzeige „Dienst dhcp bereit“). */
  start() { this.loop.start(); }

  stop() { this.loop.stop(); }

  telemetry() {
    const st = this.service.state || {};
    const l = this.service.leases || {};
    const f = st.foreign && typeof st.foreign === 'object' ? st.foreign : {};
    const live = this.service.kind === 'ready';
    return {
      service: this.service.kind,
      mode: this.cfg.mode,
      gen: this.cfg.gen || 0,
      applied: this.written.gen || 0,
      problem: this.problem,
      state: live ? (typeof st.state === 'string' ? st.state : null) : null,
      reason: live && typeof st.reason === 'string' ? st.reason : null,
      detail: live && typeof st.detail === 'string' ? st.detail.slice(0, 200) : null,
      serviceGen: live && Number.isSafeInteger(st.gen) ? st.gen : null,
      since: live && Number.isFinite(st.since) ? st.since : null,
      startedAt: live && Number.isFinite(st.startedAt) ? st.startedAt : null,
      startedOnce: live ? st.startedOnce === true : null,
      foreign: live ? {
        seen: f.seen === true, alarm: f.alarm === true, count: Number.isInteger(f.count) ? f.count : 0,
        at: Number.isFinite(f.at) ? f.at : null, checkedAt: Number.isFinite(f.checkedAt) ? f.checkedAt : null,
        servers: Array.isArray(f.servers) ? f.servers.slice(0, 4).map((s) => ({ ip: typeof s.ip === 'string' ? s.ip : null, router: s.router === true })) : [],
      } : null,
      kea: live && st.kea ? { version: typeof st.kea.version === 'string' ? st.kea.version : null, running: st.kea.running === true } : null,
      leases: live && Number.isInteger(l.active) ? { active: l.active, sinceStart: Number.isInteger(l.sinceStart) ? l.sinceStart : 0, at: l.at || null } : null,
      address: this.address,
    };
  }
}

module.exports = { DhcpManager, REPORT_PATH, START_FLAG, TICK_MS };
