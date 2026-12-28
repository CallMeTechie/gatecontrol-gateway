'use strict';

// Selbsttest „Was dieses Gateway kann“ (Schritt 2 des Entwurfs „Notleitung, DHCP und
// Haus-Failover“; hier docs/platform-check.md, Vertrag im Server docs/feature-platform-check.md).
//
// Baut auf dem Selbsttest der Notleitung auf (src/uplink/platform.js, `failoverUplink`) und
// prüft dazu die Bausteine der späteren Schritte: `routing`, `vip`, `dhcp` und den Hinweis
// `dhcpServers` (wer im Heimnetz heute Adressen vergibt). Ergebnis im Heartbeat:
//
//   telemetry.platformCheck = { failoverUplink, routing, vip, dhcp, dhcpServers, address, dhcpHa }
//   (address: feste Adresse im Heimnetz – Voraussetzung der DHCP-Rolle, Schritt 3;
//    dhcpHa: Ausfallschutz mit zwei Gateways – Hook, Port, Partner, Uhrzeit, Schritt 4)
//   telemetry.platformCheckRun = { at, durationMs, trigger, handled, running, skipped }
//   telemetry.capabilities += 'platform-check'
//
// Wann: 15 s nach dem Start (also auch nach jedem Update) und auf „Erneut prüfen“
// (`features.platform_check.run`: neue Kennung = sofort prüfen, auch die Notleitung).
//
// Sicherheit: nichts bleibt am Netz. Jede Probe läuft einzeln abgesichert (guard.js: Rückbau
// steht vor der Änderung fest, Zeitgrenze, Abbruch beim Beenden); vor jedem Lauf werden Reste
// eines abgestürzten Laufs entfernt. Einzelne Proben lassen sich mit GC_SELFTEST_SKIP abschalten.

const logger = require('../logger');
const { readJson, writeJson } = require('../features/persist');
const { runGuarded } = require('./guard');
const { iptablesState } = require('./iptables');
const P = require('./probes');
const realSys = require('./sys');
const uplinkPlatform = require('../uplink/platform');

const STATE_FILE = 'platform-check.json';
const ORDER = ['routing', 'vip', 'dhcp', 'dhcpServers', 'address', 'dhcpHa'];
const PROBES = { routing: P.routing, vip: P.vip, dhcp: P.dhcp, dhcpServers: P.dhcpServers, address: P.address, dhcpHa: P.dhcpHa };
const START_DELAY_MS = 15_000;
const PROBE_TIMEOUT_MS = 20_000;
const STOP_WAIT_MS = 8_000;
const CAPABILITY = 'platform-check';

/** GC_SELFTEST_SKIP="vip,dhcp-servers" → Set der Proben, die nicht laufen */
function parseSkip(raw) {
  const out = new Set();
  for (const w of String(raw || '').split(/[\s,;]+/)) {
    const k = w.trim().toLowerCase().replace(/[-_]/g, '');
    const hit = ORDER.find((n) => n.toLowerCase() === k);
    if (hit) out.add(hit);
    if (k === 'all') ORDER.forEach((n) => out.add(n));
  }
  return out;
}

const REASON_RE = /^[a-z0-9_]{1,32}$/;
function clean(r) {
  const x = r && typeof r === 'object' ? r : {};
  const o = { ...x };
  o.ok = x.ok === true ? true : (x.ok === false ? false : null);
  o.reason = typeof x.reason === 'string' && REASON_RE.test(x.reason) ? x.reason : (o.ok ? null : 'error');
  o.hints = Array.isArray(x.hints) ? x.hints.filter((h) => typeof h === 'string' && REASON_RE.test(h)).slice(0, 8) : [];
  if (typeof o.detail === 'string') o.detail = o.detail.slice(0, 120);
  return o;
}

class PlatformCheck {
  /**
   * io.exec(bin, args) → Promise<{ ok, stdout, stderr, code }>   ohne Shell
   * uplink: UplinkManager (runSelfTest, platformCheck)
   * lan() → { iface, lanIp, cidr } | null     homeRouter() → IPv4 | null
   * oui(mac) → Hersteller | null
   * ownDhcp() → true, solange der eigene Kea läuft (DHCP-Rolle); runtime 'native'|'container'|null
   * onAddress(result) → das Ergebnis der Probe „feste Adresse“ an die DHCP-Rolle weitergeben
   * iptables() → welche Fassung der Kernel kann (iptables.js)
   * haInfo() → Ausfallschutz der DHCP-Rolle (Rolle, läuft, Herzschlag); clockProbe() → { date } einer Zeitquelle
   */
  constructor({ io, uplink = null, lan = () => null, homeRouter = () => null, stateDir = null, sys = realSys, oui = null,
    now = Date.now, skip = parseSkip(process.env.GC_SELFTEST_SKIP), timeoutMs = PROBE_TIMEOUT_MS, rand = Math.random, informWaitMs = undefined,
    ownDhcp = () => false, runtime = null, onAddress = null, addressRecheckMs = undefined, haInfo = () => null, clockProbe = null, hooksDir = undefined, iptables = iptablesState }) {
    Object.assign(this, { io, uplink, lan, homeRouter, stateDir, sys, oui, now, skip, timeoutMs, rand, informWaitMs, ownDhcp, runtime, onAddress, addressRecheckMs, haInfo, clockProbe, hooksDir, iptables });
    this.results = {};
    this.run = { at: null, durationMs: null, trigger: null, running: false };
    this.current = null;
    this.again = null;
    this.stopped = false;
    this.ac = null;
    this.timer = null;
    const s = (stateDir && readJson(stateDir, STATE_FILE)) || {};
    this.handled = Number.isSafeInteger(s.handled) ? s.handled : 0;
  }

  _save() {
    if (this.stateDir) {
      try { writeJson(this.stateDir, STATE_FILE, { handled: this.handled }); } catch (err) { logger.debug({ err: err.message }, 'platform check: state not saved'); }
    }
  }

  async _exec(bin, args) {
    try { return await this.io.exec(bin, args); } catch (err) { return { ok: false, stdout: '', stderr: String(err && err.message), code: 1 }; }
  }

  /** Erster Lauf kurz nach dem Start (die Notleitung prüft sich schon beim Start selbst). */
  start(delayMs = START_DELAY_MS) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.runAll('start').catch(() => {}); }, delayMs);
    if (this.timer.unref) this.timer.unref();
  }

  /** `features.platform_check` aus dem Config-Pull: neue Kennung `run` = „Erneut prüfen“. */
  apply(raw) {
    const id = raw && typeof raw === 'object' && Number.isSafeInteger(raw.run) && raw.run > 0 ? raw.run : 0;
    if (!id || id === this.handled) return null;
    this.handled = id;
    this._save();
    logger.info('platform check: run requested from the portal');
    return this.runAll('manual', { uplink: true });
  }

  /** Ein Lauf zur Zeit; eine Anfrage währenddessen läuft danach noch einmal. */
  runAll(trigger = 'manual', { uplink = false } = {}) {
    if (this.stopped) return Promise.resolve(null);
    if (this.current) {
      this.again = { trigger, uplink: uplink || !!(this.again && this.again.uplink) };
      return this.current;
    }
    this.current = this._run(trigger, uplink).finally(() => {
      this.current = null;
      const a = this.again;
      this.again = null;
      if (a && !this.stopped) this.runAll(a.trigger, a).catch(() => {});
    });
    return this.current;
  }

  /** Reste eines abgebrochenen Laufs (Absturz, Stromausfall) – jeder Befehl darf scheitern. */
  async _leftovers(iface) {
    await P.leftovers((b, a) => this._exec(b, a), this.sys, iface);
    for (const [bin, args] of uplinkPlatform.leftovers()) await this._exec(bin, args);
  }

  async _run(trigger, uplinkToo) {
    const t0 = this.now();
    this.ac = new AbortController();
    this.run = { ...this.run, running: true, trigger };
    let lan = null;
    let homeRouter = null;
    try { lan = this.lan(); } catch (_e) { lan = null; }
    try { homeRouter = this.homeRouter(); } catch (_e) { homeRouter = null; }
    try {
      await this._leftovers(lan && lan.iface);
      if (uplinkToo && this.uplink) {
        try { await this.uplink.runSelfTest(); } catch (err) { logger.warn({ err: err.message }, 'platform check: backup line self-test failed'); }
      }
      const env = { iptables: this.iptables(), sys: this.sys, lan, homeRouter, oui: this.oui, rand: this.rand, ownDhcp: this.ownDhcp, runtime: this.runtime, addressRecheckMs: this.addressRecheckMs, haInfo: this.haInfo, clockProbe: this.clockProbe, ...(this.hooksDir ? { hooksDir: this.hooksDir } : {}), ...(this.informWaitMs ? { waitMs: this.informWaitMs } : {}) };
      for (const name of ORDER) {
        if (this.ac.signal.aborted) { this.results[name] = clean({ ok: null, reason: 'aborted' }); continue; }
        if (this.skip.has(name)) { this.results[name] = clean({ ok: null, reason: 'skipped' }); continue; }
        // eslint-disable-next-line security/detect-object-injection -- name aus ORDER
        const probe = PROBES[name];
        const r = await runGuarded((ctx) => probe(ctx, env), {
          exec: (b, a) => this._exec(b, a), timeoutMs: this.timeoutMs, signal: this.ac.signal,
          onUndoError: (bin, args, res) => logger.debug({ bin, args: args.join(' '), err: String(res.stderr || '').slice(0, 120) }, 'platform check: undo step had nothing to do'),
        });
        // eslint-disable-next-line security/detect-object-injection -- name aus ORDER
        this.results[name] = clean(r);
        if (name === 'address' && this.onAddress) { try { this.onAddress(this.results.address); } catch (_e) { /* nur Anzeige */ } }
      }
    } finally {
      this.run = { at: t0, durationMs: Math.max(0, this.now() - t0), trigger, running: false };
      this.ac = null;
    }
    logger.info({ trigger, ...Object.fromEntries(ORDER.map((n) => [n, this.results[n] ? (this.results[n].ok === null ? `untestable:${this.results[n].reason}` : (this.results[n].ok ? 'ok' : `no:${this.results[n].reason}`)) : null])) }, 'platform check: done');
    return this.platformCheck();
  }

  /** Beim Beenden: laufende Probe abbrechen und ihren Rückbau abwarten (höchstens 8 s). */
  async stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.ac) this.ac.abort();
    if (this.current) {
      let t = null;
      await Promise.race([this.current.catch(() => {}), new Promise((r) => { t = setTimeout(r, STOP_WAIT_MS); })]);
      clearTimeout(t);
    }
  }

  platformCheck() {
    const up = this.uplink && typeof this.uplink.platformCheck === 'function' ? this.uplink.platformCheck() : {};
    const out = { ...up };
    for (const n of ORDER) {
      // eslint-disable-next-line security/detect-object-injection -- n aus ORDER
      out[n] = this.results[n] || { ok: null, reason: 'not_tested', hints: [] };
    }
    return out;
  }

  telemetry() {
    return { at: this.run.at, durationMs: this.run.durationMs, trigger: this.run.trigger, handled: this.handled, running: !!this.current, skipped: [...this.skip] };
  }
}

module.exports = { PlatformCheck, parseSkip, CAPABILITY, ORDER, STATE_FILE };
