'use strict';

// Haus-Failover (Schritt 5) – Gateway-Seite. Vertrag im Server: docs/feature-house-failover.md; hier
// docs/house-failover.md.
//
// Standardmäßig aus. Erst `features.house.enabled` im Config-Pull schaltet es ein – und nur, wenn der Selbsttest
// `routing` und `vip` bestanden hat. Dann:
//   • keepalived mit einer eigenen VRRP-Instanz hält die schwebende Router-Adresse (VIP) der ausgewählten Geräte
//     (nopreempt, advert_int 1, Unicast an die Partner, Kennwort, Prüfskript „Gateway bereit“, Meldeskript)
//   • Weiterleiten NUR für die ausgewählten Geräte (iptables GC_HOUSE_FWD): normal an den Heimrouter ohne NAT
//     (asymmetrisch, ICMP-Redirects aus); im Notbetrieb dieses Gateways (Notleitung aktiv) Policy-Routing über
//     die eigene Tabelle zum Ersatzrouter mit MASQUERADE, Conntrack der Geräte bei jedem Wegwechsel geleert
//   • Topf „Geräte“: Bytes über LTE je Gerät, Grenze je Monat und Tag → nur die Geräte werden gesperrt;
//     Drosselung je Gerät (hashlimit)
//   • Ereignisse house_role / house_path / house_volume über den Bericht der Notleitung
//   • Lastverteilung (Schritt 6, optional): eine zweite Adresse B als zweite VRRP-Instanz im selben keepalived, mit
//     gekreuzten Prioritäten vom Server – normal hält jedes Gateway eine Adresse, fällt eines aus, hält das andere
//     beide. Weiterleiten/NAT gelten je Gerät, also für beide Adressen gleich. Rolle je Adresse in telemetry.house.vips.
// Abschalten, ein anderer Satz Einstellungen oder ein Fehler mitten im Einrichten räumen alles wieder ab; was
// zuletzt gesetzt war, steht in /state/house.json (auch nach einem Absturz wird aufgeräumt).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const logger = require('../logger');
const { loop } = require('../features/status');
const { readJson, writeJson } = require('../features/persist');
const { Volume, MB } = require('../uplink/volume');
const { normalizeHouse } = require('./config');
const N = require('./net');

const STATE_FILE = 'house.json';
const TICK_MS = 5_000;
const STOP_WAIT_MS = 3_000;
const RETRY_MS = 30_000;
const WARN_RATIO = 0.8;
const RUN_DIR_DEFAULT = '/run/gc-house';
const FORWARD_FILE = '/proc/sys/net/ipv4/ip_forward';

function defaultSys() {
  return {
    readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch (_e) { return null; } },
    writeText(file, text) { fs.writeFileSync(file, text); },
  };
}
function defaultProc() {
  return {
    alive(pid) { try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; } },
    signal(pid, sig) { try { process.kill(pid, sig); return true; } catch (_e) { return false; } },
  };
}

class HouseManager {
  /**
   * io.exec(bin, args) → Promise<{ ok, stdout, stderr }>
   * lan() → { iface, lanIp, cidr } | null
   * uplink() → { applied: { router, address, prefix, iface } | null, failover: boolean }   Zustand der Notleitung
   * platform() → telemetry.platformCheck (routing, vip)
   * emit(event)            Ereignis an den Server (über den Bericht der Notleitung)
   * excludeAddresses(list) Router-Adresse nicht als LAN zählen
   */
  constructor({ io, lan, uplink = () => ({ applied: null, failover: false }), platform = () => ({}), emit = () => {}, excludeAddresses = () => {},
    stateDir = null, runDir = process.env.GC_HOUSE_RUN_DIR || RUN_DIR_DEFAULT, fsx = fs, sys = defaultSys(), proc = defaultProc(),
    now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { io, lan, uplink, platform, emit, excludeAddresses, stateDir, runDir, fsx, sys, proc, now, sleep });
    this.cfg = normalizeHouse(undefined);
    this.applied = null;          // { iface, lanIp, vip, prefix, network, devices, path, confHash }
    this.path = 'lan';
    this.pathSince = null;
    this.role = null;             // 'master' | 'backup' | 'fault' | 'starting'
    this.roleSince = null;
    this.holds = false;
    this.roleB = null;            // Adresse B (Lastverteilung): 'master' | 'backup' | 'fault' | 'starting' | null
    this.roleBSince = null;
    this.holdsB = false;
    this.staleB = null;           // abgelöste Adresse B: { vip, prefix, iface } – wird im nächsten Takt entfernt, falls noch da
    this.exhausted = false;
    this.hints = new Set();
    this.lastError = null;
    this.busy = false;
    this.restarts = 0;
    const s = (stateDir && readJson(stateDir, STATE_FILE)) || {};
    this.lastApplied = s.applied && typeof s.applied === 'object' ? s.applied : null;
    this.forwardSet = s.forwardSet === true;
    this.volume = new Volume(s.volume, this.now());
    this.dayPer = s.dayPer && typeof s.dayPer === 'object' && s.day === this.volume.day ? { ...s.dayPer } : {};
    this.lastPer = null;
    this.warned = { month: s.warned && s.warned.month === this.volume.month ? s.warned.month : null, day: s.warned && s.warned.day === this.volume.day ? s.warned.day : null };
    this.loop = loop(() => this.tick(), () => TICK_MS);
    this.chain = Promise.resolve();
  }

  // ─── Zustand in /state ──────────────────────────────────────────────
  _save() {
    if (!this.stateDir) return;
    writeJson(this.stateDir, STATE_FILE, {
      applied: this.applied || this.lastApplied, forwardSet: this.forwardSet, volume: this.volume.toJSON(),
      day: this.volume.day, dayPer: this.dayPer, warned: this.warned,
    });
  }

  async _exec(bin, args) {
    try { return await this.io.exec(bin, args); } catch (err) { return { ok: false, stdout: '', stderr: String(err && err.message), code: err && err.code }; }
  }

  _file(name) { return path.join(this.runDir, name); }
  _write(name, text, mode = 0o644) {
    const f = this._file(name);
    const tmp = `${f}.tmp`;
    this.fsx.writeFileSync(tmp, text, { mode });
    this.fsx.renameSync(tmp, f);
    try { this.fsx.chmodSync(f, mode); } catch (_e) { /* tmpfs ohne chmod */ }
  }
  _read(name) { try { return this.fsx.readFileSync(this._file(name), 'utf8'); } catch (_e) { return null; } }

  /** Kann diese Plattform es? (Selbsttest routing + vip) → null oder Grund */
  _unsupported() {
    let pc = {};
    try { pc = this.platform() || {}; } catch (_e) { pc = {}; }
    if (!pc.routing || pc.routing.ok !== true) return 'no_routing';
    if (!pc.vip || pc.vip.ok !== true) return 'no_vip';
    return null;
  }

  capable() { return this._unsupported() === null; }

  // ─── Einstellungen anwenden ─────────────────────────────────────────
  apply(raw) {
    this.raw = raw;
    const run = this.chain.then(() => this._apply(raw), () => this._apply(raw));
    this.chain = run.catch((err) => { this.lastError = String(err.message).slice(0, 200); logger.warn({ err: err.message }, 'house: apply failed'); });
    return this.chain;
  }

  async _apply(raw) {
    const cfg = normalizeHouse(raw);
    const was = this.cfg.enabled;
    this.cfg = cfg;
    if (!cfg.enabled) {
      this.loop.stop();
      if (was || this.applied || this.lastApplied) await this.teardown('off');
      this._save();
      return;
    }
    // eingeschaltet: der Takt läuft immer – er versucht es nach einem Fehler oder vor dem ersten Selbsttest erneut
    if (!was) this.loop.start(1_000);
    this.attemptAt = this.now();
    const why = this._unsupported();
    if (why) {
      this.lastError = why;
      if (this.applied || this.lastApplied) await this.teardown('unsupported');
      this._save();
      return;
    }
    try {
      await this._setup();
      this.lastError = null;
    } catch (err) {
      // Fehler mitten im Einrichten: alles wieder weg – keine halbe Weiterleitung, keine Adresse ohne Regeln
      this.lastError = String(err.message).slice(0, 200);
      logger.warn({ err: err.message }, 'house: setup failed — removing everything');
      await this.teardown('error');
    }
    this._save();
  }

  async _setup() {
    const lan = this.lan();
    if (!lan || !lan.iface || !lan.lanIp || !lan.cidr) throw new Error('no LAN');
    const pfx = Number(String(lan.cidr).split('/')[1]);
    if (pfx !== this.cfg.prefix || !require('./config').hostInNet(lan.lanIp, this.cfg.vip, this.cfg.prefix)) throw new Error('net_mismatch');
    const cfg = this.cfg;
    const b = cfg.b ? { vip: cfg.b.vip, vrid: cfg.b.vrid, priority: cfg.b.priority } : null;
    const conf = N.keepalivedConf({ iface: lan.iface, lanIp: lan.lanIp, vip: cfg.vip, prefix: cfg.prefix, vrid: cfg.vrid, priority: cfg.priority, peers: cfg.peers, auth: cfg.auth, runDir: this.runDir, b, preemptDelay: cfg.preemptDelayS });
    const confHash = crypto.createHash('sha256').update(conf).digest('hex');
    const want = { iface: lan.iface, lanIp: lan.lanIp, vip: cfg.vip, prefix: cfg.prefix, network: cfg.network, devices: cfg.devices.slice(), rateKbit: cfg.rateKbit,
      vipB: b ? b.vip : null, devicesA: cfg.devicesA.slice(), devicesB: cfg.b ? cfg.b.devices.slice() : [] };
    const prev = this.applied || this.lastApplied;
    // Adresse B neu, anders oder weg: keepalived lädt neu (A bleibt, wo sie ist); die alte B entfernt der nächste Takt,
    // falls keepalived sie beim Neuladen nicht selbst abgibt
    if (prev && prev.vipB && prev.vipB !== want.vipB && prev.iface === want.iface && prev.prefix === want.prefix) this.staleB = { vip: prev.vipB, prefix: prev.prefix, iface: prev.iface };
    // andere Schnittstelle, Adresse oder Netz: erst alles weg (auch Reste aus /state nach einem Neustart)
    if (prev && (prev.iface !== want.iface || prev.vip !== want.vip || prev.prefix !== want.prefix || prev.lanIp !== want.lanIp)) await this.teardown('changed');
    // Vorhaben zuerst merken: bricht der Prozess mitten im Einrichten ab, räumt der nächste Start auf
    this.lastApplied = { ...want, path: (prev && prev.path) || 'lan' };
    this._save();
    await this._ensureForward();
    await this._ensureChains(want);
    // Router-Adressen nie als LAN zählen (Scan, lan_ip, DNS-Filter-Adressen)
    this.excludeAddresses(want.vipB ? [cfg.vip, want.vipB] : [cfg.vip]);
    const devicesChanged = !this.applied || JSON.stringify(this.applied.devices) !== JSON.stringify(want.devices) || this.applied.rateKbit !== want.rateKbit;
    this.applied = { ...want, path: this.path, confHash: this.applied ? this.applied.confHash : null };
    await this._syncPath(devicesChanged || !prev);
    await this._ensureKeepalived(conf, confHash);
    this._ready(true);
    this.lastApplied = this.applied;
  }

  async _ensureForward() {
    const v = (this.sys.readText(FORWARD_FILE) || '').trim();
    if (v === '1') return;
    try {
      this.sys.writeText(FORWARD_FILE, '1');
      this.forwardSet = true;
      this.hints.add('forward_set');
    } catch (_e) {
      throw new Error('forward_off');
    }
  }

  async _ensureChains(want) {
    for (const [chain, table] of [[N.CHAIN_FWD, 'filter'], [N.CHAIN_LTE, 'filter'], [N.CHAIN_OUT, 'filter'], [N.CHAIN_NAT, 'nat']]) {
      const r = await this._exec('iptables', N.newChainArgs(chain, table));
      if (!r.ok && !/exists/i.test(r.stderr || '')) throw new Error(`iptables ${table}/${chain}: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
    await this._ensureJumps();
    await this._exec('iptables', N.flushChainArgs(N.CHAIN_OUT));
    for (const a of N.outRules(want.iface)) {
      const r = await this._exec('iptables', a);
      if (!r.ok) throw new Error(`iptables redirect rule: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
  }

  /** Sprünge an Platz 1 sicherstellen (Selbstheilung: eine Firewall des Hosts kann sie entfernen). */
  async _ensureJumps() {
    for (const j of N.JUMPS) {
      const c = await this._exec('iptables', N.jumpArgs('-C', j));
      if (c.ok) continue;
      const r = await this._exec('iptables', N.jumpArgs('-I', j));
      if (!r.ok) throw new Error(`iptables jump ${j.from}: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
  }

  // ─── Weg: Heimrouter oder LTE ───────────────────────────────────────
  /** Welcher Weg gilt jetzt? LTE nur, wenn die Notleitung dieses Gateways eingerichtet und aktiv ist. */
  _wantPath() {
    let u = null;
    try { u = this.uplink() || null; } catch (_e) { u = null; }
    const ok = !!(u && u.applied && u.applied.router && u.applied.address);
    if (!ok) this.hints.add('no_uplink'); else this.hints.delete('no_uplink');
    return ok && u.failover ? 'lte' : 'lan';
  }

  async _syncPath(force = false) {
    const a = this.applied;
    if (!a) return;
    const want = this._wantPath();
    if (want === this.path && !force) return;
    const from = this.path;
    if (from === 'lte' || force) await this._count();
    if (want === 'lte') {
      const u = this.uplink().applied;
      for (const args of N.tableRoutes({ backupRouter: u.router, backupAddress: u.address, backupPrefix: u.prefix, iface: a.iface })) {
        const r = await this._exec('ip', args);
        if (!r.ok) throw new Error(`route not set: ${(r.stderr || '').trim().slice(0, 120)}`);
      }
      await this._fillLte();
      await this._fill(N.CHAIN_NAT, N.natRules({ devices: a.devices, iface: a.iface, network: a.network, prefix: a.prefix }), 'nat');
      await this._fill(N.CHAIN_FWD, N.fwdRules('lte', a.devices, a.iface));
      await this._rules(true);
    } else {
      await this._rules(false);
      await this._fill(N.CHAIN_FWD, N.fwdRules('lan', a.devices, a.iface));
      await this._exec('iptables', N.flushChainArgs(N.CHAIN_LTE));
      await this._exec('iptables', N.flushChainArgs(N.CHAIN_NAT, 'nat'));
      await this._exec('ip', N.flushTableArgs());
    }
    if (want !== 'lte') { this.lastPer = null; this.volume.lastRaw = null; }
    if (want !== from) {
      // alte Verbindungen (mit oder ohne NAT) gelten auf dem neuen Weg nicht mehr
      await this._forget(a.devices);
      this.path = want;
      this.pathSince = this.now();
      a.path = want;
      this.lastApplied = { ...a };
      this._save();
      this.emit({ kind: 'house_path', path: want, master: this.holds || this.holdsB, at: this.now() });
      logger.info({ path: want }, want === 'lte' ? 'house: devices go over the backup line' : 'house: devices back on the home router');
    }
  }

  /**
   * Weg LTE: die Routen der Tabelle „haus“ sicherstellen. War die LAN-Schnittstelle kurz weg (Kabel, Switch, Neustart
   * des Hosts-Netzes), hat der Kernel sie gelöscht – ohne sie gingen die Geräte im Notbetrieb ins Leere, sobald dieses
   * Gateway die Adresse (wieder) hält.
   */
  async _ensureTable() {
    const a = this.applied;
    if (!a || this.path !== 'lte') return;
    const r = await this._exec('ip', N.showTableArgs());
    if (r.ok && N.hasDefault(r.stdout)) return;
    const u = (this.uplink() || {}).applied;
    if (!u) return;
    for (const args of N.tableRoutes({ backupRouter: u.router, backupAddress: u.address, backupPrefix: u.prefix, iface: a.iface })) await this._exec('ip', args);
    logger.info('house: routes of the house table restored');
  }

  async _fill(chain, rules, table = 'filter') {
    await this._exec('iptables', N.flushChainArgs(chain, table));
    for (const args of rules) {
      const r = await this._exec('iptables', args);
      if (!r.ok) throw new Error(`iptables ${chain}: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
  }

  async _fillLte() {
    const a = this.applied;
    // was die alte Kette gezählt hat, zuerst anrechnen – die neue beginnt bei 0
    if (this.path === 'lte') await this._count();
    await this._fill(N.CHAIN_LTE, N.lteRules({ devices: a.devices, exhausted: this.exhausted }));
    this.volume.lastRaw = 0;
    this.lastPer = Object.fromEntries(a.devices.map((d) => [d, 0]));
    if (this.exhausted) return;
    let ok = true;
    for (const args of N.throttleRules({ network: a.network, prefix: a.prefix, rateKbit: a.rateKbit })) {
      const r = await this._exec('iptables', args);
      if (!r.ok) ok = false;
    }
    if (ok) this.hints.delete('no_throttle'); else this.hints.add('no_throttle');
  }

  async _rules(on) {
    await this._delPrio(N.PRIO_HOUSE);
    await this._delPrio(N.PRIO_MAIN);
    if (!on) return;
    const a = this.applied;
    for (const d of a.devices) {
      const m = await this._exec('ip', N.ruleMainArgs('add', d, a.iface));
      const h = await this._exec('ip', N.ruleHouseArgs('add', d, a.iface));
      if (!m.ok || !h.ok) throw new Error(`rule not set: ${((m.ok ? h : m).stderr || '').trim().slice(0, 120)}`);
    }
  }

  async _delPrio(prio) {
    for (let i = 0; i < 2 * 64 + 4; i++) {
      const r = await this._exec('ip', N.ruleDelPrioArgs(prio));
      if (!r.ok) break;
    }
  }

  async _forget(devices) {
    let ok = true;
    for (const d of devices) {
      for (const args of N.conntrackArgs(d)) {
        const r = await this._exec('conntrack', args);
        // „0 flow entries have been deleted“ ist kein Fehler; fehlt das Programm: Hinweis
        if (!r.ok && /ENOENT|not found/i.test(r.stderr || '')) ok = false;
      }
    }
    if (ok) this.hints.delete('no_conntrack'); else this.hints.add('no_conntrack');
  }

  // ─── keepalived ─────────────────────────────────────────────────────
  _pid() {
    const n = Number(String(this._read('keepalived.pid') || '').trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  }
  _running() { const p = this._pid(); return !!(p && this.proc.alive(p)); }

  async _ensureKeepalived(conf, confHash) {
    this.fsx.mkdirSync(this.runDir, { recursive: true, mode: 0o755 });
    this._write('check.sh', N.checkScript(this.runDir), 0o755);
    this._write('notify.sh', N.notifyScript(this.runDir), 0o755);
    const changed = this.applied.confHash !== confHash || this._read('keepalived.conf') !== conf;
    if (changed) this._write('keepalived.conf', conf, 0o600);
    if (!this.applied.vipB) { try { this.fsx.unlinkSync(this._file('state.b')); } catch (_e) { /* nicht da */ } }
    if (this._running()) {
      if (changed) this.proc.signal(this._pid(), 'SIGHUP');
    } else {
      // Rest eines hart beendeten keepalived: die Adressen dürfen nicht ohne VRRP auf der Schnittstelle bleiben
      await this._dropVip(this.applied);
      await this._dropVip(this._bOf(this.applied));
      if (this.staleB) { await this._dropVip(this.staleB); this.staleB = null; }
      for (const f of ['state', 'state.b']) { try { this.fsx.unlinkSync(this._file(f)); } catch (_e) { /* nicht da */ } }
      if (this.applied.vipB) { this.roleB = 'starting'; this.roleBSince = this.now(); }
      const r = await this._exec('keepalived', N.keepalivedArgs(this.runDir));
      if (!r.ok) throw new Error(`keepalived: ${(r.stderr || '').trim().split('\n')[0].slice(0, 120)}`);
      this.role = 'starting';
      this.roleSince = this.now();
    }
    this.applied.confHash = confHash;
  }

  /** Adresse B als { vip, prefix, iface } (für _dropVip) oder null */
  _bOf(a) { return a && a.vipB ? { vip: a.vipB, prefix: a.prefix, iface: a.iface } : null; }

  async _dropVip(a) {
    if (!a || !a.vip || !a.iface) return;
    try {
      const shown = await this._exec('ip', ['-4', '-o', 'addr', 'show', 'dev', a.iface]);
      if (shown.ok && N.holdsVip(shown.stdout, a.vip)) await this._exec('ip', ['-4', 'addr', 'del', `${a.vip}/${a.prefix}`, 'dev', a.iface]);
    } catch (_e) { /* ungültig gespeichert */ }
  }

  async _stopKeepalived() {
    const pid = this._pid();
    if (pid && this.proc.alive(pid)) {
      // SIGTERM: keepalived gibt die Adresse ab und meldet Priorität 0 – der Partner übernimmt sofort
      this.proc.signal(pid, 'SIGTERM');
      const t0 = this.now();
      while (this.proc.alive(pid) && this.now() - t0 < STOP_WAIT_MS) await this.sleep(100);
      if (this.proc.alive(pid)) this.proc.signal(pid, 'SIGKILL');
    }
  }

  _ready(ok) {
    try {
      this.fsx.mkdirSync(this.runDir, { recursive: true, mode: 0o755 });
      this._write('ready', ok ? 'ok' : 'fail');
    } catch (err) { logger.debug({ err: err.message }, 'house: ready file not written'); }
  }

  /** Rolle einer Instanz aus keepalived (Datei `state` bzw. `state.b`) und der Adresse auf der Schnittstelle. */
  _roleOf(addrText, vip, stateFile, current) {
    const holds = !!addrText && N.holdsVip(addrText, vip);
    const st = N.parseState(this._read(stateFile));
    let role = current || 'starting';
    if (!this._running()) role = 'fault';
    else if (holds) role = 'master';
    else if (st && st.state === 'FAULT') role = 'fault';
    else if (st && (st.state === 'BACKUP' || st.state === 'MASTER')) role = 'backup';
    return { role, holds };
  }

  /** Rollen je Adresse (A und – bei der Lastverteilung – B) lesen, Wechsel melden. */
  async _readRole() {
    const a = this.applied;
    if (!a) return;
    const shown = await this._exec('ip', ['-4', '-o', 'addr', 'show', 'dev', a.iface]);
    const text = shown.ok ? shown.stdout : '';
    // abgelöste Adresse B: keepalived hat sie beim Neuladen nicht abgegeben → selbst entfernen
    if (this.staleB) {
      if (this.staleB.vip !== a.vipB && text && N.holdsVip(text, this.staleB.vip)) await this._dropVip(this.staleB);
      this.staleB = null;
    }
    const lb = !!a.vipB;
    const ra = this._roleOf(text, a.vip, 'state', this.role);
    const before = this.role;
    this.holds = ra.holds;
    if (ra.role !== before) {
      this.role = ra.role;
      this.roleSince = this.now();
      if (ra.role !== 'starting') {
        this.emit({ kind: 'house_role', role: ra.role, path: this.path, ...(lb ? { vip: 'A' } : {}), at: this.now() });
        logger.info({ role: ra.role, vip: 'A' }, 'house: router address role');
      }
      // abgegeben: NAT-Zuordnungen der Geräte dieser Adresse gelten auf dem Partner nicht
      if (before === 'master' && ra.role !== 'master') await this._forget(lb ? (a.devicesA || a.devices) : a.devices);
    }
    if (!lb) {
      if (this.roleB) this.emit({ kind: 'house_role', role: 'off', was: this.roleB, vip: 'B', at: this.now() });
      this.roleB = null; this.roleBSince = null; this.holdsB = false;
      return;
    }
    const rb = this._roleOf(text, a.vipB, 'state.b', this.roleB);
    const beforeB = this.roleB;
    this.holdsB = rb.holds;
    if (rb.role !== beforeB) {
      this.roleB = rb.role;
      this.roleBSince = this.now();
      if (rb.role !== 'starting') {
        this.emit({ kind: 'house_role', role: rb.role, path: this.path, vip: 'B', at: this.now() });
        logger.info({ role: rb.role, vip: 'B' }, 'house: router address role');
      }
      if (beforeB === 'master' && rb.role !== 'master') await this._forget(a.devicesB || []);
    }
  }

  // ─── Zähler und Topf „Geräte“ ───────────────────────────────────────
  async _count() {
    const a = this.applied;
    if (!a || this.path !== 'lte') { this.lastPer = null; return; }
    const r = await this._exec('iptables', N.listArgs(N.CHAIN_LTE));
    if (!r.ok) return;
    const { per, total } = N.parseLteBytes(r.stdout, a.devices);
    const now = this.now();
    const day = this.volume.day;
    this.volume.add(total, now);
    if (this.volume.day !== day) this.dayPer = {};
    if (this.lastPer) {
      for (const [ip, b] of Object.entries(per)) {
        const prev = this.lastPer[ip];
        const delta = prev === undefined ? 0 : (b >= prev ? b - prev : b);
        if (delta > 0) this.dayPer[ip] = (this.dayPer[ip] || 0) + delta;
      }
    }
    this.lastPer = per;
  }

  /** Grenzen prüfen: Monat und Tag; Ereignisse je Stufe einmal je Zeitraum. → true, wenn sich die Sperre änderte */
  _checkLimits() {
    const now = this.now();
    const day = this.volume.day;
    this.volume.check(0, now); // nur Tag/Monat weiterschalten
    if (this.volume.day !== day) this.dayPer = {};
    const lim = [
      { period: 'month', bytes: this.volume.monthBytes, limit: this.cfg.limitMb * MB, key: this.volume.month },
      { period: 'day', bytes: this.volume.dayBytes, limit: this.cfg.dayLimitMb * MB, key: this.volume.day },
    ];
    let exhausted = false;
    for (const l of lim) {
      if (!l.limit) continue;
      const w = this.warned[l.period];
      if (l.bytes >= l.limit) {
        exhausted = true;
        if (w !== `${l.key}:x`) {
          this.warned[l.period] = `${l.key}:x`;
          this.emit({ kind: 'house_volume', level: 'exhausted', period: l.period, bytes: l.bytes, limitBytes: l.limit, at: now });
        }
      } else if (l.bytes >= l.limit * WARN_RATIO && w !== `${l.key}:w` && w !== `${l.key}:x`) {
        this.warned[l.period] = `${l.key}:w`;
        this.emit({ kind: 'house_volume', level: 'warn', period: l.period, bytes: l.bytes, limitBytes: l.limit, at: now });
      }
    }
    // gemeinsamer Topf (Lastverteilung, mehrere Gateways): der Server sieht die Summe voll → auch hier sperren
    if (this.cfg.block) exhausted = true;
    const changed = exhausted !== this.exhausted;
    this.exhausted = exhausted;
    return changed;
  }

  // ─── Der Takt (alle 5 s) ────────────────────────────────────────────
  async tick() {
    if (!this.cfg.enabled || this.busy) return;
    if (!this.applied) {
      // noch nicht eingerichtet (Selbsttest steht aus, Fehler beim Einrichten): alle 30 s erneut
      if (this.now() - (this.attemptAt || 0) >= RETRY_MS) await this.apply(this.raw);
      return;
    }
    this.busy = true;
    try {
      await this.chain;
      if (!this.applied) return;
      await this._ensureJumps();
      if (!this._running()) {
        // keepalived weg (abgestürzt, von außen beendet): neu starten
        this.restarts += 1;
        logger.warn({ restarts: this.restarts }, 'house: keepalived not running — starting it again');
        const conf = this._read('keepalived.conf');
        if (conf) await this._ensureKeepalived(conf, this.applied.confHash);
      }
      await this._readRole();
      await this._count();
      if (this._checkLimits() && this.path === 'lte') await this._fillLte();
      await this._syncPath(false);
      await this._ensureTable();
      this._ready(true);
    } catch (err) {
      this.lastError = String(err.message).slice(0, 200);
      this._ready(false);
      logger.warn({ err: err.message }, 'house: tick failed');
    } finally {
      this._save();
      this.busy = false;
    }
  }

  /**
   * Alles entfernen, was das Haus-Failover gesetzt hat – auch nach einem Neustart aus /state. Jeder Schritt für
   * sich (ein Fehler hält die übrigen nicht auf).
   */
  async teardown(why = 'off') {
    const prev = this.applied || this.lastApplied;
    this._ready(false);
    const steps = [
      () => this._stopKeepalived(),
      () => this._dropVip(prev),
      () => this._dropVip(this._bOf(prev)),
      () => this._dropVip(this.staleB),
      () => this._delPrio(N.PRIO_HOUSE),
      () => this._delPrio(N.PRIO_MAIN),
      () => this._exec('ip', N.flushTableArgs()),
      async () => { for (const j of N.JUMPS) for (let i = 0; i < 8; i++) { const r = await this._exec('iptables', N.jumpArgs('-D', j)); if (!r.ok) break; } },
      async () => {
        for (const [chain, table] of [[N.CHAIN_FWD, 'filter'], [N.CHAIN_LTE, 'filter'], [N.CHAIN_OUT, 'filter'], [N.CHAIN_NAT, 'nat']]) {
          await this._exec('iptables', N.flushChainArgs(chain, table));
          await this._exec('iptables', N.delChainArgs(chain, table));
        }
      },
      async () => { if (prev && Array.isArray(prev.devices) && prev.path === 'lte') await this._forget(prev.devices.filter((d) => N.parseIpv4(d))); },
      async () => {
        if (!this.forwardSet) return;
        try { this.sys.writeText(FORWARD_FILE, '0'); } catch (_e) { /* nur lesbar */ }
        this.forwardSet = false;
      },
      async () => { for (const f of ['keepalived.conf', 'check.sh', 'notify.sh', 'state', 'state.b', 'ready']) { try { this.fsx.unlinkSync(this._file(f)); } catch (_e) { /* nicht da */ } } },
    ];
    for (const s of steps) {
      try { await s(); } catch (err) { logger.debug({ err: err.message }, 'house: teardown step failed'); }
    }
    this.excludeAddresses([]);
    const wasMaster = this.role === 'master';
    const roleB = this.roleB;
    this.applied = null;
    this.lastApplied = null;
    this.staleB = null;
    this.path = 'lan';
    this.pathSince = null;
    this.holds = false;
    this.holdsB = false;
    this.exhausted = false;
    this.lastPer = null;
    if (this.role && this.role !== 'starting' && why !== 'restart') this.emit({ kind: 'house_role', role: 'off', was: wasMaster ? 'master' : this.role, ...(roleB ? { vip: 'A' } : {}), at: this.now() });
    if (roleB && roleB !== 'starting' && why !== 'restart') this.emit({ kind: 'house_role', role: 'off', was: roleB, vip: 'B', at: this.now() });
    this.role = null;
    this.roleSince = null;
    this.roleB = null;
    this.roleBSince = null;
    this._save();
    logger.info({ why }, 'house: removed');
  }

  /**
   * Beim Beenden des Prozesses (Update, Neustart): keepalived ordentlich beenden – die Router-Adresse geht sofort an
   * den Partner. Die Regeln bleiben; der nächste Start übernimmt sie oder räumt auf.
   */
  async stop() {
    this.loop.stop();
    if (!this.applied) return;
    this._ready(false);
    try { await this._stopKeepalived(); await this._dropVip(this.applied); await this._dropVip(this._bOf(this.applied)); } catch (err) { logger.debug({ err: err.message }, 'house: stop'); }
  }

  /** Bytes des Topfs „Geräte“ für telemetry.uplink.bytes */
  bytes() { return { devToday: this.volume.dayBytes, devMonth: this.volume.monthBytes }; }

  telemetry() {
    const cfg = this.cfg;
    let state = 'off';
    if (cfg.enabled) {
      const why = this._unsupported();
      if (why) state = 'unsupported';
      else state = this.applied ? 'active' : 'error';
    }
    const devs = this.applied ? this.applied.devices : (cfg.enabled ? cfg.devices : []);
    return {
      enabled: cfg.enabled,
      mode: cfg.enabled ? cfg.mode : 'off',
      gen: cfg.gen || 0,
      state,
      role: this.role,
      holds: this.holds,
      roleSince: this.roleSince,
      path: this.applied ? this.path : null,
      pathSince: this.pathSince,
      exhausted: this.exhausted,
      devices: devs.length,
      // Bytes über LTE heute, je Gerät in der Reihenfolge von features.house.devices – nie eine Adresse
      devBytes: devs.map((d) => this.dayPer[d] || 0),
      bytes: { today: this.volume.dayBytes, month: this.volume.monthBytes },
      limitBytes: cfg.enabled && cfg.limitMb ? cfg.limitMb * MB : 0,
      dayLimitBytes: cfg.enabled && cfg.dayLimitMb ? cfg.dayLimitMb * MB : 0,
      keepalived: { running: this.applied ? this._running() : false, restarts: this.restarts },
      hints: [...this.hints].sort(),
      problem: cfg.problem || this.lastError || null,
      // Lastverteilung (Schritt 6): Rolle je Adresse – A wie oben, B nur mit zweiter Adresse; nie die Adressen selbst
      lb: !!(this.applied && this.applied.vipB),
      vips: this.applied && this.applied.vipB ? [
        { name: 'A', role: this.role, holds: this.holds, since: this.roleSince },
        { name: 'B', role: this.roleB, holds: this.holdsB, since: this.roleBSince },
      ] : [{ name: 'A', role: this.role, holds: this.holds, since: this.roleSince }],
      blocked: cfg.enabled ? cfg.block || null : null,
      problemB: cfg.enabled ? cfg.problemB || null : null,
    };
  }
}

module.exports = { HouseManager, STATE_FILE, TICK_MS };
