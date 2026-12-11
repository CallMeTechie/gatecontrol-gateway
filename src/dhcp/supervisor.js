'use strict';

// Dienst dhcp (docs/dhcp.md): startet, überwacht und stoppt ISC Kea DHCPv4 – nur auf Wunsch des
// Gateways. Läuft im eigenen Container (gleiches Image, Host-Netz, nur NET_RAW + NET_BIND_SERVICE),
// damit ein Update oder Neustart des Gateway-Containers die Adressvergabe nicht unterbricht.
//
// Austausch über das Volume /gc-dhcp (überlebt Neustarts, so startet die Adressvergabe nach einem
// Stromausfall auch ohne Gateway und Server wieder):
//
//   want.json        vom Gateway: { v: 1, gen, mode: 'off'|'prepare'|'on', net: { iface, lanIp, cidr, mac, bcast, router } }
//   kea-dhcp4.json   vom Gateway: die Konfiguration für Kea (src/dhcp/config.js buildKea)
//   state.json       von hier, alle 5 s: { v, at, mode, gen, state, reason, since, foreign, kea, events: [...] }
//   leases.json      von hier: { at, gen, startedAt, active, sinceStart, list: [...] }
//   run.json         von hier: { gen, startedOnce } – ob diese Einrichtung schon einmal lief
//   leases/          Lease-Datei von Kea (memfile)
//
// Zustände: idle · invalid · no_lan · guard_unavailable · prepared · waiting_foreign · blocked_foreign ·
// starting · running · failed · stopping
//
// Schutz: Vor JEDEM Start von Kea prüft der Wächter (guard.js), ob ein anderer DHCP-Server antwortet.
// Antwortet einer, startet Kea nicht: beim ersten Mal (Umstellung, der Heimrouter vergibt noch)
// „waiting_foreign“, danach „blocked_foreign“ (Alarm). Läuft Kea, prüft der Wächter alle 30 Min.;
// ein fremder Server ist dann ein Alarm, Kea läuft weiter.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const guard = require('./guard');
const { readLeases } = require('./leases');
const realSys = require('../platform/sys');

const TICK_MS = 5000;
const RECHECK_MS = 20_000;
const WATCH_MS = (() => { const n = Number(process.env.GC_DHCP_WATCH_MIN); return (Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 30) * 60_000; })();
const START_GRACE_MS = 3000;
const STOP_WAIT_MS = 5000;
const LEASE_EVERY_MS = 30_000;
const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000];
const MAX_EVENTS = 100;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const MODES = ['off', 'prepare', 'on'];

function readJson(file, max = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(file);
    if (st.size > max) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_e) { return null; }
}

function writeJson(file, v) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_e) {
    try { fs.unlinkSync(tmp); } catch (_x) { /* nicht angelegt */ }
    return false;
  }
}

/** Kea-Meldungskennungen (DHCP4_…, DHCPSRV_…) aus der Ausgabe – nie Adressen oder MACs. */
function keaIds(text) {
  const ids = String(text || '').match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{3,60}\b/g) || [];
  return [...new Set(ids)].slice(-6).join(' ').slice(0, 200) || null;
}

/** want.json → geprüfter Wunsch oder null */
function parseWant(w) {
  if (!w || w.v !== 1 || !MODES.includes(w.mode)) return null;
  const n = w.net && typeof w.net === 'object' ? w.net : {};
  const net = {
    iface: IFACE_RE.test(n.iface || '') ? n.iface : null,
    lanIp: IPV4.test(n.lanIp || '') ? n.lanIp : null,
    cidr: typeof n.cidr === 'string' && n.cidr.length < 20 ? n.cidr : null,
    mac: MAC.test(n.mac || '') ? n.mac : null,
    bcast: IPV4.test(n.bcast || '') ? n.bcast : null,
    router: IPV4.test(n.router || '') ? n.router : null,
  };
  return { mode: w.mode, gen: Number.isSafeInteger(w.gen) ? w.gen : 0, net };
}

class DhcpSupervisor {
  /**
   * dir: /gc-dhcp · keaBin: kea-dhcp4 · runDir: Ordner für PID-Datei (tmpfs)
   * spawnKea(bin, args, opts) / checkConfig(file) → Promise<{ ok, detail }> / guardCheck(opts) – für Tests ersetzbar
   */
  constructor({ dir = '/gc-dhcp', keaBin = 'kea-dhcp4', runDir = '/run/kea', sys = realSys, now = Date.now, ifaces = () => os.networkInterfaces(),
    spawnKea = null, checkConfig = null, guardCheck = null, log = () => {}, passOutput = false, watchMs = WATCH_MS, recheckMs = RECHECK_MS, startGraceMs = START_GRACE_MS, tickMs = TICK_MS, bootId = null } = {}) {
    Object.assign(this, { dir, keaBin, runDir, sys, now, ifaces, log, passOutput, watchMs, recheckMs, startGraceMs, tickMs });
    this.spawnKea = spawnKea || ((bin, args, opts) => spawn(bin, args, opts));
    this.checkConfig = checkConfig || ((file) => this._checkConfig(file));
    this.guardCheck = guardCheck || ((o) => guard.check({ udpSocket: () => sys.udpSocket(), portBound: (p) => sys.udpPortBound(p), ...o }));
    this.bootId = bootId || crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.leaseDir = path.join(dir, 'leases');
    this.leaseFile = path.join(this.leaseDir, 'kea-leases4.csv');
    this.keaFile = path.join(dir, 'kea-dhcp4.json');
    this.proc = null;          // { child, gen, startedAt, exited, out }
    this.state = 'idle';
    this.reason = null;
    this.detail = null;
    this.since = now();
    this.mode = 'off';
    this.gen = 0;
    this.checked = { gen: -1, ok: false, detail: null };
    this.foreign = { seen: false, at: null, count: 0, servers: [], checkedAt: null, alarm: false };
    this.nextCheckAt = 0;
    this.failures = 0;
    this.retryAt = 0;
    this.leasesAt = 0;
    this.keaVersion = null;
    const prev = readJson(path.join(dir, 'state.json')) || {};
    this.events = Array.isArray(prev.events) ? prev.events.filter((e) => e && typeof e.id === 'string').slice(-MAX_EVENTS) : [];
    this.run = readJson(path.join(dir, 'run.json')) || { gen: 0, startedOnce: false };
    this.timer = null;
    this.busy = false;
    this.stopped = false;
  }

  // ─── Hilfen ─────────────────────────────────────────────────────────
  _event(kind, data = {}) {
    this.seq += 1;
    this.events.push({ id: `${this.bootId}-${this.seq}`, kind, at: this.now(), ...data });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.log('info', { kind }, 'dhcp: event');
  }

  _set(state, reason = null, detail = null) {
    if (state !== this.state || reason !== this.reason) this.since = this.now();
    this.state = state;
    this.reason = reason;
    this.detail = detail;
  }

  _checkConfig(file) {
    return new Promise((resolve) => {
      execFile(this.keaBin, ['-t', file], { timeout: 15_000, env: this._keaEnv() }, (err, so, se) => {
        resolve({ ok: !err, detail: err ? keaIds(`${so}\n${se}`) || String(err.code || 'error') : null });
      });
    });
  }

  _keaEnv() {
    return { PATH: process.env.PATH || '/usr/sbin:/usr/bin:/sbin:/bin', KEA_DHCP_DATA_DIR: this.leaseDir, KEA_PIDFILE_DIR: this.runDir, KEA_LOCKFILE_DIR: 'none', TZ: process.env.TZ || 'Etc/UTC' };
  }

  _keaVersion() {
    if (this.keaVersion !== null) return;
    this.keaVersion = '';
    try {
      execFile(this.keaBin, ['-v'], { timeout: 5000 }, (err, so) => { this.keaVersion = !err && /^[0-9][0-9A-Za-z.+-]{0,30}$/.test(String(so).trim()) ? String(so).trim() : ''; });
    } catch (_e) { /* fehlt */ }
  }

  _netOk(net) {
    if (!net.iface || !net.lanIp) return false;
    const list = (this.ifaces() || {})[net.iface] || [];
    return list.some((a) => a && a.family === 'IPv4' && a.address === net.lanIp);
  }

  _saveRun() { writeJson(path.join(this.dir, 'run.json'), this.run); }

  // ─── Kea ────────────────────────────────────────────────────────────
  _startKea(gen) {
    try { fs.mkdirSync(this.leaseDir, { recursive: true, mode: 0o700 }); } catch (_e) { /* da */ }
    try { fs.mkdirSync(this.runDir, { recursive: true, mode: 0o700 }); } catch (_e) { /* tmpfs */ }
    const child = this.spawnKea(this.keaBin, ['-c', this.keaFile], { env: this._keaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const p = { child, gen, startedAt: this.now(), exited: null, out: '' };
    // Ausgabe von Kea: ins Protokoll des Containers und die letzten 8 KB für die Fehlerkennung
    const keep = (b) => { p.out = (p.out + String(b)).slice(-8192); if (this.passOutput) { try { process.stdout.write(b); } catch (_e) { /* zu */ } } };
    if (child.stdout) child.stdout.on('data', keep);
    if (child.stderr) child.stderr.on('data', keep);
    child.on('error', (err) => { p.exited = { code: err && err.code ? String(err.code) : 'spawn_error', signal: null }; });
    child.on('exit', (code, signal) => { p.exited = { code, signal }; });
    this.proc = p;
    this._set('starting');
    this.log('info', { gen }, 'dhcp: kea started');
  }

  /** Kea sauber beenden: SIGTERM, bis 5 s warten, sonst SIGKILL. */
  async _stopKea(why) {
    const p = this.proc;
    if (!p) return;
    this._set('stopping');
    if (!p.exited) {
      try { p.child.kill('SIGTERM'); } catch (_e) { /* schon weg */ }
      const t0 = this.now();
      while (!p.exited && this.now() - t0 < STOP_WAIT_MS) await new Promise((r) => setTimeout(r, 100));
      if (!p.exited) { try { p.child.kill('SIGKILL'); } catch (_e) { /* weg */ } }
    }
    this.proc = null;
    this._event('stopped', { why, gen: p.gen });
    this.log('info', { why }, 'dhcp: kea stopped');
  }

  async _guard(net, { phase }) {
    const r = await this.guardCheck({ net, router: net.router });
    this.foreign.checkedAt = this.now();
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || 'error' };
    const seen = r.count > 0;
    const servers = (r.servers || []).map((s) => ({ ip: s.ip, router: !!s.router }));
    if (seen && !this.foreign.seen) this.foreign.at = this.now();
    if (!seen) this.foreign.at = null;
    // Alarm nur, wo ein fremder Server ein Problem ist: Kea lief schon einmal (Start blockiert) oder läuft
    const alarm = seen && (phase === 'running' || (phase === 'start' && this.run.startedOnce));
    if (alarm && !this.foreign.alarm) this._event('foreign', { phase, count: r.count, servers });
    if (!seen && this.foreign.alarm) this._event('foreign_clear', {});
    this.foreign = { ...this.foreign, seen, count: r.count, servers, alarm };
    return { ok: true, seen };
  }

  // ─── Ein Schritt ────────────────────────────────────────────────────
  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try { await this._tick(); } catch (err) {
      this.log('warn', { err: String(err && err.message).slice(0, 200) }, 'dhcp: tick failed');
    } finally {
      this.busy = false;
      this._writeState();
    }
  }

  async _tick() {
    this._keaVersion();
    const want = parseWant(readJson(path.join(this.dir, 'want.json')));
    const mode = want ? want.mode : 'off';
    this.mode = mode;
    this.gen = want ? want.gen : 0;
    const p = this.proc;
    // Kea ist von selbst beendet
    if (p && p.exited) {
      this.proc = null;
      const ids = keaIds(p.out);
      this.failures += 1;
      this.retryAt = this.now() + BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)];
      this._event('failed', { code: p.exited.code == null ? null : String(p.exited.code).slice(0, 20), signal: p.exited.signal || null, detail: ids });
      this._set('failed', 'kea_exit', ids);
    }
    if (mode === 'off') {
      if (this.proc) await this._stopKea('off');
      if (this.run.gen || this.run.startedOnce) { this.run = { gen: 0, startedOnce: false }; this._saveRun(); }
      this.foreign = { seen: false, at: null, count: 0, servers: [], checkedAt: null, alarm: false };
      this.failures = 0;
      this._set('idle');
      return;
    }
    // neue Einrichtung (vorher aus): „schon einmal gelaufen“ zurücksetzen
    if (!this.run.gen) { this.run = { gen: want.gen, startedOnce: false }; this._saveRun(); }
    if (!this._netOk(want.net)) {
      this._set('no_lan', 'net_changed');
      return;
    }
    // Konfiguration einmal je Stand prüfen
    if (this.checked.gen !== want.gen) {
      const c = await this.checkConfig(this.keaFile);
      this.checked = { gen: want.gen, ok: !!c.ok, detail: c.detail || null };
      if (!c.ok) this._event('invalid', { gen: want.gen, detail: c.detail || null });
    }
    if (!this.checked.ok) {
      this._set('invalid', 'config', this.checked.detail);
      return;
    }
    if (mode === 'prepare') {
      if (this.proc) await this._stopKea('prepare');
      if (this.now() >= this.nextCheckAt) {
        this.nextCheckAt = this.now() + this.recheckMs;
        const g = await this._guard(want.net, { phase: 'prepare' });
        if (!g.ok) { this._set('guard_unavailable', g.reason); return; }
      }
      this._set('prepared', this.foreign.seen ? 'foreign_seen' : 'no_foreign');
      return;
    }
    // mode 'on'
    if (this.proc) {
      // neuer Stand: Kea lädt die Konfiguration neu (SIGHUP), ohne die Leases zu verlieren
      if (this.proc.gen !== want.gen) {
        try { this.proc.child.kill('SIGHUP'); } catch (_e) { /* beendet */ }
        this.proc.gen = want.gen;
        this._event('reconfigured', { gen: want.gen });
      }
      if (this.state === 'starting' && this.now() - this.proc.startedAt >= this.startGraceMs) {
        this.failures = 0;
        if (!this.run.startedOnce || this.run.gen !== want.gen) { this.run = { gen: want.gen, startedOnce: true }; this._saveRun(); }
        this._event('started', { gen: want.gen });
        this.nextCheckAt = this.now() + this.watchMs;
        this._set('running');
      } else if (this.state !== 'starting') {
        this._set('running', this.foreign.seen ? 'foreign_seen' : null);
      }
      if (this.state === 'running' && this.now() >= this.nextCheckAt) {
        this.nextCheckAt = this.now() + this.watchMs;
        await this._guard(want.net, { phase: 'running' });
        this._set('running', this.foreign.seen ? 'foreign_seen' : null);
      }
      if (this.now() - this.leasesAt >= LEASE_EVERY_MS) this._writeLeases();
      return;
    }
    // Kea läuft nicht: nach einem Absturz kurz warten, dann vor dem Start immer der Wächter
    if (this.now() < this.retryAt) return;
    if (this.now() < this.nextCheckAt && (this.state === 'waiting_foreign' || this.state === 'blocked_foreign' || this.state === 'guard_unavailable')) return;
    this.nextCheckAt = this.now() + this.recheckMs;
    const g = await this._guard(want.net, { phase: 'start' });
    if (!g.ok) { this._set('guard_unavailable', g.reason); return; }
    if (g.seen) {
      this._set(this.run.startedOnce ? 'blocked_foreign' : 'waiting_foreign', 'foreign_seen');
      return;
    }
    this._startKea(want.gen);
  }

  _writeLeases() {
    this.leasesAt = this.now();
    const list = readLeases(this.leaseFile, { now: this.now() });
    const startedAt = this.proc ? this.proc.startedAt : null;
    writeJson(path.join(this.dir, 'leases.json'), {
      v: 1, at: this.now(), gen: this.gen, startedAt,
      active: list.length,
      sinceStart: startedAt ? list.filter((l) => l.cltt && l.cltt >= startedAt - 1000).length : 0,
      list,
    });
  }

  _writeState() {
    writeJson(path.join(this.dir, 'state.json'), {
      v: 1, at: this.now(), pid: process.pid, mode: this.mode, gen: this.gen,
      state: this.state, reason: this.reason, detail: this.detail, since: this.since,
      startedAt: this.proc ? this.proc.startedAt : null,
      foreign: this.foreign, failures: this.failures, startedOnce: !!this.run.startedOnce,
      kea: { version: this.keaVersion || null, running: !!(this.proc && !this.proc.exited) },
      events: this.events,
    });
  }

  start() {
    try { fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); } catch (_e) { /* Volume */ }
    const loop = async () => {
      await this.tick();
      if (!this.stopped) { this.timer = setTimeout(loop, this.tickMs); }
    };
    loop();
  }

  /** Beim Beenden des Containers: Kea sauber stoppen (Leases sind dann sicher geschrieben). */
  async stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
    if (this.proc) await this._stopKea('shutdown');
    this._set('idle', 'shutdown');
    this._writeState();
  }
}

module.exports = { DhcpSupervisor, parseWant, keaIds, readJson, writeJson, TICK_MS, WATCH_MS, RECHECK_MS };
