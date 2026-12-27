'use strict';

// Notleitung (Ersatz-Internet über einen beliebigen LTE-/5G-Router im Heimnetz) – Gateway-Seite.
// Vertrag im Server: docs/feature-uplink-failover.md; hier docs/uplink-failover.md.
//
// Standardmäßig aus. Erst `features.uplink.enabled` im Config-Pull schaltet sie ein – und nur, wenn
// der Selbsttest (platform.js) zeigt, dass diese Plattform es kann (Fähigkeit `failover-uplink`).
//
// Eingeschaltet:
//   • zweite Adresse im Netz des Ersatzrouters auf der vorhandenen Schnittstelle des Heimnetzes
//     (zählt nicht als LAN: discovery/lanInterfaces.excludeAddresses)
//   • eigene Routing-Tabelle (Netz + Default über den Ersatzrouter), Quellregel für Testläufe
//   • alle 10 s: Server über den Festnetz-Weg erreichbar? (TCP mit der LAN-Adresse als Quelle)
//   • Umschalten (machine.js): nur der Weg zum Server – Server-Adresse und WireGuard-Endpunkt –
//     geht über den Ersatzrouter. Das Heimnetz selbst bleibt unberührt.
//   • regelmäßiger Testlauf der Ersatzleitung (Standard alle 30 Min., versetzt): Router antwortet,
//     dann TLS zum Server von der zweiten Adresse (GET /api/v1/gateway/uplink/test)
//   • Datenzähler mit Begrenzung (volume.js)
//   • Ereignisse an POST /api/v1/gateway/uplink, gepuffert in /state/uplink.json (jede `id` wirkt
//     beim Server nur einmal)

const crypto = require('node:crypto');
const logger = require('../logger');
const { loop } = require('../features/status');
const { readJson, writeJson } = require('../features/persist');
const { parseWgShowDump } = require('../core/wireguard');
const { normalizeUplink } = require('./config');
const N = require('./net');
const { UplinkMachine } = require('./machine');
const { Volume, MB } = require('./volume');
const { selfTest } = require('./platform');
const pin = require('./pin');
const probesReal = require('./probes');

const REPORT_PATH = '/api/v1/gateway/uplink';
const STATE_FILE = 'uplink.json';
const TICK_MS = 10_000;
const RESOLVE_MS = 10 * 60 * 1000;
const MAX_QUEUE = 300;
const MAX_BATCH = 50;
const TEST_FAILS_DOWN = 2;
const TEST_ESTIMATE_BYTES = 8 * 1024;
const WG_INTERFACE = 'gatecontrol0';

const isIpv4 = (x) => !!N.parseIpv4(x);

class UplinkManager {
  /**
   * io.exec(bin, args) → Promise<{ ok, stdout, stderr, code }>
   * lan() → { iface, lanIp } | null      Schnittstelle und Adresse des Heimnetzes
   * homeRouter() → IPv4 | null           Default-Gateway (Heimrouter), für die Ursache
   * resolve(host) → Promise<[IPv4]>      echte Namensauflösung (vor dem Notbetrieb)
   * excludeAddresses(list)               eigene zweite Adresse nicht als LAN zählen
   */
  constructor({ config, io, reporter, stateDir = null, lan, homeRouter = () => null, resolve, excludeAddresses = () => {}, probes = probesReal, now = Date.now, rand = Math.random, bootId = null }) {
    Object.assign(this, { config, io, reporter, stateDir, lan, homeRouter, resolve, excludeAddresses, probes, now, rand });
    this.bootId = bootId || crypto.randomBytes(4).toString('hex');
    this.seq = 0;
    this.cfg = normalizeUplink(undefined);
    this.platform = null;
    this.applied = null;          // { address, prefix, iface, router } – was gerade gesetzt ist
    this.targets = { serverHost: null, serverPort: 443, serverIps: [], endpointIp: null, endpointPort: null, resolvedAt: 0 };
    this.failRules = [];          // gesetzte Ziele der „to“-Regeln
    this.lanRules = [];           // [{ lanIp, target }]
    this.wgDrop = null;           // { ip, port } gesetzte Sperre (Limit aufgebraucht)
    this.counter = null;          // 'iptables' | 'wireguard'
    this.wgBase = null;           // WireGuard-Zählerstand beim Umschalten (Rückfall ohne iptables)
    this.queue = [];
    this.test = { lastAt: null, ok: null, ms: null, reason: null, fails: 0, down: false, nextAt: null, handledId: 0, running: false };
    this.bytesAtFailover = 0;
    this.busy = false;
    this.lastError = null;
    const s = this._read();
    this.machine = new UplinkMachine({ now: this.now(), restore: s.machine });
    this.volume = new Volume(s.volume, this.now());
    this.queue = Array.isArray(s.queue) ? s.queue.filter((e) => e && typeof e.id === 'string' && typeof e.kind === 'string').slice(-MAX_QUEUE) : [];
    this.lastApplied = s.applied && typeof s.applied === 'object' ? s.applied : null;
    if (s.test && typeof s.test === 'object') {
      this.test.handledId = Number.isSafeInteger(s.test.handledId) ? s.test.handledId : 0;
      this.test.down = s.test.down === true;
    }
    if (Number.isSafeInteger(s.bytesAtFailover)) this.bytesAtFailover = s.bytesAtFailover;
    this.loop = loop(() => this.tick(), () => TICK_MS);
    this.chain = Promise.resolve();
    pin.install();
  }

  // ─── Zustand in /state ──────────────────────────────────────────────
  _read() { return (this.stateDir && readJson(this.stateDir, STATE_FILE)) || {}; }
  _save() {
    if (!this.stateDir) return;
    writeJson(this.stateDir, STATE_FILE, {
      queue: this.queue, volume: this.volume.toJSON(), machine: this.machine.snapshot(), applied: this.applied || this.lastApplied,
      test: { handledId: this.test.handledId, down: this.test.down }, bytesAtFailover: this.bytesAtFailover,
    });
  }

  _id() { this.seq += 1; return `${this.bootId}-${this.seq}`; }
  _event(e) {
    this.queue.push({ id: this._id(), ...e });
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    logger.info({ kind: e.kind }, 'uplink: event');
  }

  async _exec(bin, args) {
    try { return await this.io.exec(bin, args); } catch (err) { return { ok: false, stdout: '', stderr: String(err && err.message), code: err && err.code }; }
  }

  // ─── Selbsttest ─────────────────────────────────────────────────────
  /** Selbsttest (einmal je Start; parallele Aufrufe teilen sich den Lauf). */
  runSelfTest() {
    if (!this.selfTestRun) this.selfTestRun = this._selfTest().finally(() => { this.selfTestRun = null; });
    return this.selfTestRun;
  }

  async _selfTest() {
    let wgUp = true;
    const w = await this._exec('wg', ['show', WG_INTERFACE, 'listen-port']);
    if (!w.ok) wgUp = false;
    try {
      this.platform = await selfTest({ io: { exec: (b, a) => this._exec(b, a) }, lan: this.lan(), wgUp });
    } catch (err) {
      this.platform = { ok: false, reason: 'no_policy_routing', counter: null, detail: String(err.message).slice(0, 120) };
    }
    logger.info({ ok: this.platform.ok, reason: this.platform.reason, counter: this.platform.counter }, 'uplink: platform self-test');
    return this.platform;
  }

  capable() { return !!(this.platform && this.platform.ok); }

  platformCheck() {
    const p = this.platform;
    return { failoverUplink: p ? { ok: !!p.ok, reason: p.ok ? null : p.reason, counter: p.counter || null } : { ok: false, reason: 'not_tested', counter: null } };
  }

  // ─── Einstellungen anwenden ─────────────────────────────────────────
  /** Neue `features.uplink` (roh) – nacheinander, nie zwei Anwendungen gleichzeitig. */
  apply(raw) {
    const run = this.chain.then(() => this._apply(raw), () => this._apply(raw));
    this.chain = run.catch((err) => { this.lastError = String(err.message).slice(0, 200); logger.warn({ err: err.message }, 'uplink: apply failed'); });
    return this.chain;
  }

  async _apply(raw) {
    const cfg = normalizeUplink(raw);
    const was = this.cfg.enabled;
    this.cfg = cfg;
    if (!cfg.enabled) {
      this.loop.stop();
      if (was || this.applied || this.lastApplied) await this._teardown();
      this._save();
      return;
    }
    if (!this.platform) await this.runSelfTest();
    if (!this.platform.ok) { this.loop.stop(); return; }
    await this._resolveTargets(true);
    await this._setup();
    if (this.machine.state === 'failover') { await this._failoverRules(true); await this._rebindWg(); }
    if (cfg.test && cfg.test !== this.test.handledId) this.test.nextAt = this.now();
    else if (this.test.nextAt === null) this.test.nextAt = this.now() + Math.round(this.rand() * cfg.testIntervalMin * 60_000);
    this.lastError = null;
    this._save();
    if (!was) this.loop.start(1_000);
  }

  async _resolveTargets(force) {
    const now = this.now();
    if (!force && now - this.targets.resolvedAt < RESOLVE_MS) return;
    if (this.machine.state === 'failover' && this.targets.serverIps.length) return; // im Notbetrieb die gemerkten Adressen behalten
    let host = null;
    let port = 443;
    try {
      const u = new URL(this.config.serverUrl);
      host = u.hostname;
      port = u.port ? Number(u.port) : (u.protocol === 'http:' ? 80 : 443);
    } catch (_e) { /* ungültig: keine Prüfung möglich */ }
    let ips = [];
    if (host && isIpv4(host)) ips = [host];
    else if (host) {
      try { ips = (await this.resolve(host)).filter(isIpv4); } catch (_e) { ips = []; }
      if (!ips.length) ips = pin.pinned(host) || this.targets.serverIps;
    }
    // WireGuard kennt seinen Endpunkt als Adresse – die gilt
    let epIp = null;
    let epPort = null;
    const ep = await this._exec('wg', ['show', WG_INTERFACE, 'endpoints']);
    if (ep.ok) {
      for (const line of String(ep.stdout || '').split('\n')) {
        const sp = N.splitEndpoint(line.trim().split(/\s+/)[1]);
        if (sp && isIpv4(sp.host)) { epIp = sp.host; epPort = sp.port; break; }
      }
    }
    if (!epIp) {
      const sp = N.splitEndpoint(this.config.wg && this.config.wg.endpoint);
      if (sp) {
        epPort = sp.port;
        if (isIpv4(sp.host)) epIp = sp.host;
        else { try { epIp = (await this.resolve(sp.host)).find(isIpv4) || null; } catch (_e) { epIp = null; } }
      }
    }
    this.targets = { serverHost: host, serverPort: port, serverIps: ips.slice(0, 4), endpointIp: epIp || this.targets.endpointIp, endpointPort: epPort || this.targets.endpointPort, resolvedAt: now };
    const pins = {};
    if (host && !isIpv4(host) && ips.length) pins[host] = ips.slice(0, 4);
    pin.setPins(pins);
  }

  /** Ziele der Regeln im Notbetrieb: Server-Adressen und WireGuard-Endpunkt. */
  _targetIps() {
    const set = new Set(this.targets.serverIps);
    if (this.targets.endpointIp) set.add(this.targets.endpointIp);
    return [...set].filter((x) => N.parseIpv4(x));
  }

  async _setup() {
    const lan = this.lan();
    if (!lan || !lan.iface) throw new Error('no LAN interface');
    const want = { address: this.cfg.address, prefix: this.cfg.prefix, iface: lan.iface, router: this.cfg.router };
    const prev = this.applied || this.lastApplied;
    if (prev && (prev.address !== want.address || prev.prefix !== want.prefix || prev.iface !== want.iface || prev.router !== want.router)) await this._teardown();
    const shown = await this._exec('ip', N.addrShowArgs(want.iface));
    if (!N.hasAddress(shown.stdout, want.address)) {
      const r = await this._exec('ip', N.addrAddArgs(want.address, want.prefix, want.iface));
      if (!r.ok && !/File exists/i.test(r.stderr || '')) throw new Error(`address not set: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
    this.excludeAddresses([want.address]);
    for (const args of N.tableRoutes(want)) {
      const r = await this._exec('ip', args);
      if (!r.ok) throw new Error(`route not set: ${(r.stderr || '').trim().slice(0, 120)}`);
    }
    // Quellregel genau einmal
    await this._delPrio(N.PRIO_FROM);
    const fr = await this._exec('ip', N.ruleFromArgs('add', want.address));
    if (!fr.ok) throw new Error(`rule not set: ${(fr.stderr || '').trim().slice(0, 120)}`);
    this.applied = want;
    this.lastApplied = want;
    await this._setupCounters(want.address);
  }

  async _delPrio(prio) {
    for (let i = 0; i < 32; i++) {
      const r = await this._exec('ip', N.ruleDelPrioArgs(prio));
      if (!r.ok) break;
    }
  }

  async _setupCounters(address) {
    // schon eingerichtet (neue Einstellungen ohne neue Adresse): die Zählerstände bleiben
    if (this.countersFor === address && this.counter) return;
    this.counter = this.platform && this.platform.counter === 'iptables' ? 'iptables' : 'wireguard';
    this.countersFor = address;
    if (this.counter !== 'iptables') return;
    await this._teardownCounters(address);
    for (const [chain, dir] of [[N.CHAIN_IN, 'in'], [N.CHAIN_OUT, 'out']]) {
      await this._exec('iptables', N.chainArgs('-N', chain));
      await this._exec('iptables', N.chainArgs('-F', chain));
      const a = await this._exec('iptables', N.returnRuleArgs(chain));
      const b = await this._exec('iptables', N.jumpArgs('-I', dir, address));
      if (!a.ok || !b.ok) { this.counter = 'wireguard'; await this._teardownCounters(address); return; }
    }
    this.volume.lastRaw = null;
    this.wgDrop = null;
  }

  async _teardownCounters(address) {
    if (address) {
      for (const dir of ['in', 'out']) {
        for (let i = 0; i < 8; i++) { const r = await this._exec('iptables', N.jumpArgs('-D', dir, address)); if (!r.ok) break; }
      }
    }
    for (const chain of [N.CHAIN_IN, N.CHAIN_OUT]) {
      await this._exec('iptables', N.chainArgs('-F', chain));
      await this._exec('iptables', N.chainArgs('-X', chain));
    }
    this.wgDrop = null;
  }

  /** Alles entfernen, was die Notleitung gesetzt hat (auch nach einem Neustart aus /state). */
  async _teardown() {
    const prev = this.applied || this.lastApplied;
    await this._delPrio(N.PRIO_TO);
    await this._delPrio(N.PRIO_LAN);
    await this._delPrio(N.PRIO_FROM);
    await this._exec('ip', N.flushTableArgs());
    if (prev && prev.address && prev.iface) {
      try { await this._exec('ip', N.addrDelArgs(prev.address, prev.prefix || 24, prev.iface)); } catch (_e) { /* ungültig gespeichert */ }
    }
    try { await this._teardownCounters(prev && prev.address); } catch (_e) { /* ungültig gespeichert */ }
    this.countersFor = null;
    this.counter = null;
    this.excludeAddresses([]);
    const wasFailover = this.machine.state === 'failover';
    this.applied = null;
    this.lastApplied = null;
    this.failRules = [];
    this.lanRules = [];
    pin.setActive(false);
    if (wasFailover) {
      this.machine = new UplinkMachine({ now: this.now(), restore: { switches: this.machine.switches } });
      await this._rebindWg();
    }
  }

  /** Regeln des Notbetriebs setzen (on) oder entfernen. */
  async _failoverRules(on) {
    await this._delPrio(N.PRIO_TO);
    await this._delPrio(N.PRIO_LAN);
    this.failRules = [];
    this.lanRules = [];
    if (!on) { pin.setActive(false); return; }
    const lan = this.lan();
    const exhausted = this.volume.exhausted && this.cfg.limitMb > 0;
    for (const ip of this._targetIps()) {
      // Limit aufgebraucht ohne iptables: den Endpunkt nicht mehr über die Ersatzleitung führen
      // (nur möglich, wenn er eine eigene Adresse hat; sonst sperrt iptables – s. _enforceLimit)
      if (exhausted && this.counter !== 'iptables' && ip === this.targets.endpointIp && !this.targets.serverIps.includes(ip)) continue;
      const r = await this._exec('ip', N.ruleToArgs('add', ip));
      if (r.ok) this.failRules.push(ip);
      if (lan && lan.lanIp && N.parseIpv4(lan.lanIp)) {
        const l = await this._exec('ip', N.ruleLanArgs('add', lan.lanIp, ip));
        if (l.ok) this.lanRules.push({ lanIp: lan.lanIp, target: ip });
      }
    }
    pin.setActive(true);
  }

  /**
   * WireGuard merkt sich die Absenderadresse des letzten Pakets („sticky source“), der Kernel-Treiber wie
   * wireguard-go. Damit bliebe der Tunnel auf dem alten Weg. Ein Befehl, in dieser Reihenfolge ausgeführt:
   *
   *  1. `listen-port 0`: neuer, freier Port. Den gleichen Port übergeht der Kernel-Treiber (set_port in
   *     drivers/net/wireguard/netlink.c). Außerdem verfallen so Pakete, die noch zur alten Adresse
   *     unterwegs sind; am gleichen Port setzten sie die alte Adresse sofort wieder ein.
   *  2. `endpoint` wie bisher: vergisst die Absenderadresse noch einmal, falls bis zum Schließen des
   *     alten Sockets ein Paket ankam.
   *  3. Keepalive aus und wie bisher an: schickt sofort ein Paket, damit der Server den neuen Weg kennt
   *     (sonst erst mit dem nächsten Verkehr oder Keepalive, bis zu 25 s).
   *
   * Schlüssel und Sitzung bleiben. Ein fester Port geht nicht verloren: unsere Konfiguration setzt
   * keinen (core/wireguard.js buildWgConfFile).
   */
  async _rebindWg() {
    const args = ['set', WG_INTERFACE, 'listen-port', '0'];
    const d = await this._exec('wg', ['show', WG_INTERFACE, 'dump']);
    const peers = d.ok ? parseWgShowDump(String(d.stdout || '')).peers : [];
    for (const p of peers) {
      if (!p.endpoint || p.endpoint === '(none)') continue;
      args.push('peer', p.publicKey, 'endpoint', p.endpoint);
      if (p.persistentKeepalive) args.push('persistent-keepalive', '0', 'peer', p.publicKey, 'persistent-keepalive', String(p.persistentKeepalive));
    }
    const s = await this._exec('wg', args);
    if (!s.ok) logger.warn({ err: String(s.stderr || '').trim().slice(0, 200) }, 'uplink: WireGuard rebind failed');
  }

  async _wgBytes() {
    const r = await this._exec('wg', ['show', WG_INTERFACE, 'transfer']);
    if (!r.ok) return null;
    let n = 0;
    for (const line of String(r.stdout || '').split('\n')) {
      const c = line.trim().split(/\s+/);
      if (c.length >= 3) n += (Number(c[1]) || 0) + (Number(c[2]) || 0);
    }
    return n;
  }

  // ─── Zähler und Limit ───────────────────────────────────────────────
  async _count(now) {
    if (this.counter === 'iptables') {
      const a = await this._exec('iptables', N.listChainArgs(N.CHAIN_IN));
      const b = await this._exec('iptables', N.listChainArgs(N.CHAIN_OUT));
      const inB = N.parseChainBytes(a.stdout);
      const outB = N.parseChainBytes(b.stdout);
      if (inB !== null && outB !== null) this.volume.add(inB + outB, now);
      return;
    }
    // Rückfall: nur im Notbetrieb, der Tunnel-Zähler (der Rest ist klein)
    if (this.machine.state !== 'failover') { this.wgBase = null; return; }
    const w = await this._wgBytes();
    if (w === null) return;
    if (this.wgBase === null || w < this.wgBase) { this.wgBase = w; return; }
    this.volume.addBytes(w - this.wgBase, now);
    this.wgBase = w;
  }

  async _enforceLimit() {
    const want = this.machine.state === 'failover' && this.cfg.limitMb > 0 && this.volume.exhausted && this.counter === 'iptables'
      && this.targets.endpointIp && this.targets.endpointPort ? { ip: this.targets.endpointIp, port: this.targets.endpointPort } : null;
    const same = (a, b) => (!a && !b) || (a && b && a.ip === b.ip && a.port === b.port);
    if (same(want, this.wgDrop)) return;
    if (this.wgDrop) {
      await this._exec('iptables', ['-w', '-D', N.CHAIN_OUT, '-d', `${this.wgDrop.ip}/32`, '-p', 'udp', '--dport', String(this.wgDrop.port), '-j', 'DROP']);
      this.wgDrop = null;
    }
    if (want) {
      const r = await this._exec('iptables', N.wgDropArgs(want.ip, want.port));
      if (r.ok) this.wgDrop = want;
    }
  }

  // ─── Testlauf ───────────────────────────────────────────────────────
  async runTest(manual = false) {
    if (!this.applied || this.test.running) return null;
    this.test.running = true;
    const now = this.now();
    let res;
    try {
      const r = await this.probes.pingFrom(this.applied.address, this.applied.router);
      if (!r.ok) res = { ok: false, reason: 'router', ms: null };
      else {
        const s = await this.probes.httpsTestFrom(this.applied.address, this.config.serverUrl, this.config.apiToken);
        res = s.ok ? { ok: true, reason: null, ms: s.ms } : { ok: false, reason: 'server', ms: null };
      }
    } catch (err) {
      res = { ok: false, reason: 'error', ms: null };
      logger.warn({ err: err.message }, 'uplink: test failed');
    } finally {
      this.test.running = false;
    }
    if (this.counter !== 'iptables') this.volume.addBytes(TEST_ESTIMATE_BYTES, now);
    Object.assign(this.test, { lastAt: now, ok: res.ok, ms: res.ms, reason: res.reason });
    this.test.nextAt = now + this.cfg.testIntervalMin * 60_000;
    if (res.ok) {
      if (this.test.down) this._event({ kind: 'backup_up', at: now });
      this.test.fails = 0;
      this.test.down = false;
    } else {
      this.test.fails += 1;
      if (this.test.fails >= TEST_FAILS_DOWN && !this.test.down) {
        this.test.down = true;
        this._event({ kind: 'backup_down', reason: res.reason, at: now });
      }
    }
    if (manual) this._event({ kind: 'test', ok: res.ok, reason: res.reason, ms: res.ms, at: now });
    return res;
  }

  // ─── Der Takt (alle 10 s) ───────────────────────────────────────────
  async tick() {
    if (!this.cfg.enabled || !this.applied || this.busy) return;
    this.busy = true;
    try {
      await this.chain;
      const now = this.now();
      await this._resolveTargets(false);
      const lan = this.lan() || {};
      const ip = this.targets.serverIps[0];
      if (ip) {
        // ohne LAN-Adresse lässt sich der Festnetz-Weg im Notbetrieb nicht getrennt prüfen: gilt als weg
        const primary = lan.lanIp || this.machine.state !== 'failover'
          ? await this.probes.tcpFrom(lan.lanIp || null, ip, this.targets.serverPort) : { ok: false };
        let backupOk = null;
        let cause = null;
        if (this.machine.needsBackupProbe(primary.ok)) {
          backupOk = (await this.probes.tcpFrom(this.applied.address, ip, this.targets.serverPort)).ok;
          if (this.machine.state === 'standby' && backupOk) cause = await this._cause();
        }
        const r = this.machine.step({ now, primaryOk: primary.ok, backupOk, cause });
        if (r.switchTo === 'backup') {
          this.bytesAtFailover = this.volume.monthBytes;
          await this._failoverRules(true);
          await this._rebindWg();
          logger.warn({ cause }, 'uplink: landline down — using the backup line');
        } else if (r.switchTo === 'lan') {
          await this._failoverRules(false);
          await this._rebindWg();
          logger.info('uplink: landline stable again — back to normal');
        }
        for (const e of r.events) {
          if (e.kind === 'restored') e.bytes = Math.max(0, this.volume.monthBytes - this.bytesAtFailover);
          this._event(e);
        }
      }
      await this._count(now);
      for (const e of this.volume.check(this.cfg.limitMb, now)) this._event(e);
      await this._enforceLimit();
      const manualDue = this.cfg.test && this.cfg.test !== this.test.handledId;
      if (this.machine.state === 'standby' && (manualDue || (this.test.nextAt !== null && now >= this.test.nextAt && !(this.volume.exhausted && this.cfg.limitMb > 0)))) {
        if (manualDue) this.test.handledId = this.cfg.test;
        await this.runTest(manualDue);
      } else if (manualDue && this.machine.state === 'failover') {
        // im Notbetrieb ist die Ersatzleitung ohnehin in Gebrauch: Ergebnis der laufenden Prüfung
        this.test.handledId = this.cfg.test;
        this._event({ kind: 'test', ok: !this.machine.backupDown, reason: this.machine.backupDown ? 'server' : null, ms: null, active: true, at: now });
      }
      try { await this._flush(); } catch (err) { logger.debug({ err: err.message }, 'uplink: report not delivered yet'); }
    } catch (err) {
      this.lastError = String(err.message).slice(0, 200);
      logger.warn({ err: err.message }, 'uplink: tick failed');
    } finally {
      this._save();
      this.busy = false;
    }
  }

  /** Ursache beim Umschalten: antwortet der Heimrouter noch? */
  async _cause() {
    const r = this.homeRouter();
    if (!r) return 'unknown';
    const p = await this.probes.pingFrom(null, r);
    return p.ok ? 'isp' : 'router';
  }

  async _flush() {
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      const res = await this.reporter.post(REPORT_PATH, { events: batch });
      if (res.ok || res.status === 400 || res.status === 404) {
        // 400: Form abgelehnt; 404: Server ohne Notleitung – nie erneut senden
        if (!res.ok) logger.warn({ status: res.status }, 'uplink: report refused, events dropped');
        this.queue.splice(0, batch.length);
        continue;
      }
      throw new Error(`report failed${res.status ? `: HTTP ${res.status}` : `: ${res.error}`}`);
    }
  }

  /** Beim Beenden des Prozesses: Regeln bleiben (der nächste Start übernimmt sie oder räumt auf). */
  stop() { this.loop.stop(); }

  /**
   * Haus-Failover (src/house): sein Weg folgt dem dieses Gateways – eingerichtet (Ersatzrouter, zweite Adresse) und
   * im Notbetrieb? Nie für andere Zwecke.
   */
  houseView() {
    const a = this.cfg.enabled && this.applied ? { router: this.applied.router, address: this.applied.address, prefix: this.applied.prefix, iface: this.applied.iface } : null;
    return { applied: a, failover: !!a && this.machine.state === 'failover' };
  }

  /** Ereignis des Haus-Failovers (house_role, house_path, house_volume) – geht mit dem nächsten Bericht an den Server. */
  pushEvent(e) {
    if (!e || typeof e.kind !== 'string' || !/^house_[a-z]{1,16}$/.test(e.kind)) return;
    this._event(e);
    this._save();
  }

  telemetry() {
    const cfg = this.cfg;
    const m = this.machine;
    let state = 'off';
    if (cfg.enabled) state = !this.capable() ? 'unsupported' : (!this.applied ? 'error' : m.state);
    const backupState = m.state === 'failover' ? (m.backupDown ? 'down' : 'ok') : (this.test.down ? 'down' : (this.test.ok === true ? 'ok' : (this.test.ok === false ? 'failing' : 'unknown')));
    return {
      enabled: cfg.enabled,
      state,
      active: m.state === 'failover' ? 'backup' : 'lan',
      since: m.since,
      lostAt: m.lostAt,
      cause: m.cause,
      unstable: m.unstable,
      switchesHour: m.switchesInHour(this.now()),
      backup: { state: backupState, reason: this.test.reason, lastTestAt: this.test.lastAt, lastTestOk: this.test.ok, lastTestMs: this.test.ms, nextTestAt: this.test.nextAt },
      bytes: { gwToday: this.volume.dayBytes, gwMonth: this.volume.monthBytes },
      limitBytes: cfg.limitMb ? cfg.limitMb * MB : 0,
      exhausted: !!(cfg.limitMb && this.volume.exhausted),
      counter: this.counter,
      testIntervalMin: cfg.testIntervalMin,
      testHandled: this.test.handledId,
      pending: this.queue.length,
      problem: cfg.problem || this.lastError || null,
    };
  }
}

module.exports = { UplinkManager, REPORT_PATH, STATE_FILE, TICK_MS, TEST_FAILS_DOWN };
