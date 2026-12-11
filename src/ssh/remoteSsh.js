'use strict';

// „Fernwartung per SSH“ (docs/deployment/raspberry-pi.md „Fernwartung per SSH“): GateControls öffentlicher
// Schlüssel kommt per Config-Pull (features.ssh), angewendet wird er vom Root-Skript gatecontrol-ssh
// (rpi/rootfs/usr/local/sbin/gatecontrol-ssh). Der Gateway-Prozess selbst ändert nichts am SSH des Hosts:
//
//   * Pi-Image (hardware.json ssh_start): der Container (nicht root, read-only) schreibt den Wunsch nach
//     /state/ssh.want und das Flag /state/ssh-apply; gatecontrol-ssh.path startet das Skript auf dem Host.
//   * Proxmox-LXC (nativ, der Dienst läuft als root in einem LXC): der Dienst ruft dasselbe Skript direkt
//     auf – es gilt nur für den LXC, nie für den Proxmox-Host.
//   * Docker/Synology: keine Fähigkeit – der Container darf und soll den SSH des Rechners nicht anfassen.
//
// Das Skript schreibt /state/ssh-status (KEY=VALUE, ohne Geheimnisse); daraus meldet telemetry() den
// Host-Key-Fingerprint, die angewendeten Schlüssel und den Zustand von sshd (telemetry.features.ssh).
// Der Server pinnt den Host-Key aus dem Heartbeat. Ein privater Schlüssel ist hier nie im Spiel.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const logger = require('../logger');

const WANT_FILE = 'ssh.want';
const FLAG_FILE = 'ssh-apply';
const STATUS_FILE = 'ssh-status';
const STATUS_MAX = 4096;
const COMMENT = 'gatecontrol:server';
// ed25519: Blob = string "ssh-ed25519" + string 32 Byte = 51 Byte = 68 Zeichen Base64 ohne Auffüllung
const KEY_RE = /^ssh-ed25519 (AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?: gatecontrol:server)?$/;
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const MAX_KEYS = 2;
const REPO = path.join(__dirname, '..', '..');
const SCRIPT = path.join(REPO, 'rpi', 'rootfs', 'usr', 'local', 'sbin', 'gatecontrol-ssh');
const SCRIPT_LIB = path.join(REPO, 'rpi', 'rootfs', 'usr', 'local', 'lib', 'gatecontrol');
const ERRORS = new Set(['want_invalid', 'key_invalid', 'key_missing', 'from_invalid', 'listen_invalid', 'listen_missing', 'sshd_missing',
  'user_failed', 'authorized_keys_failed', 'sshd_config_failed', 'host_keys_failed', 'sshd_enable_failed', 'sshd_restart_failed',
  'sshd_start_failed', 'sshd_stop_failed', 'ssh_keygen_missing', 'script_failed']);

/** IPv4 ohne Null-, Loopback-, Multicast- oder Broadcast-Adresse (wie valid_ipv4 im Skript). */
function usableIpv4(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip) || /(^|\.)0\d/.test(ip)) return false;
  const a = Number(ip.split('.')[0]);
  return a !== 0 && a !== 127 && a < 224;
}

/** Fingerprint wie `ssh-keygen -l -E sha256`: SHA256:<Base64 ohne „=“> über den Schlüssel-Blob. */
function fingerprintOf(blobB64) {
  return 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(blobB64, 'base64')).digest('base64').replace(/=+$/, '');
}

/**
 * features.ssh aus dem Config-Pull → { enabled, keys: [{ line, fp }], from }. Server-Eingabe: nur ed25519-Zeilen
 * (höchstens zwei, ohne Optionen, Kommentar höchstens „gatecontrol:server“) und eine IPv4 des Hubs. Alles andere → aus.
 */
function normalizeSsh(raw) {
  const off = { enabled: false, keys: [], from: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled !== true) return off;
  const list = Array.isArray(raw.keys) ? raw.keys : [];
  if (!list.length || list.length > MAX_KEYS) return off;
  const keys = [];
  for (const k of list) {
    const m = typeof k === 'string' ? KEY_RE.exec(k.trim()) : null;
    if (!m) return off;
    const fp = fingerprintOf(m[1]);
    if (!keys.some((x) => x.fp === fp)) keys.push({ line: 'ssh-ed25519 ' + m[1], fp });
  }
  const fromList = Array.isArray(raw.from) ? raw.from : [raw.from];
  const from = fromList.find((x) => usableIpv4(x)) || null;
  if (!from) return off;
  return { enabled: true, keys, from };
}

function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

/** KEY=VALUE-Datei → Objekt (nur bekannte Form, erste Fundstelle). */
function parseKv(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!/^[a-z_0-9]{1,32}$/.test(k) || k in out) continue;
    out[k] = line.slice(i + 1).trim().slice(0, 600);
  }
  return out;
}

/** Läuft dieser Dienst nativ als root in einem LXC (scripts/install-pve.sh)? */
function nativeLxc({ readFile = (f) => fs.readFileSync(f, 'utf8'), exists = fs.existsSync, uid = () => (process.getuid ? process.getuid() : -1) } = {}) {
  try {
    if (process.env.GC_SSH_NATIVE === 'off') return false;
    if (uid() !== 0 || exists('/.dockerenv')) return false;
    return readFile('/run/systemd/container').trim() === 'lxc' && exists(SCRIPT);
  } catch { return false; }
}

class RemoteSsh {
  /**
   * @param {{ stateDir?: string|null, hostProfile?: object|null, tunnelIp?: string, native?: boolean, run?: Function, now?: Function }} o
   *   run(env) → Promise: ruft gatecontrol-ssh auf (nur LXC; Tests ersetzen es)
   */
  constructor({ stateDir = null, hostProfile = null, tunnelIp = '', native = nativeLxc(), run = null, now = Date.now } = {}) {
    Object.assign(this, { stateDir, hostProfile, now });
    this.tunnelIp = String(tunnelIp || '').split('/')[0];
    this.platform = stateDir && hostProfile && hostProfile.ssh_start === true ? 'rpi' : (stateDir && native ? 'lxc' : null);
    this.run = run || ((env) => new Promise((resolve) => {
      execFile(SCRIPT, [], { env: { ...process.env, ...env }, timeout: 120000 }, (err) => {
        if (err) logger.warn({ code: err.code }, 'ssh: gatecontrol-ssh failed');
        resolve(!err);
      });
    }));
    this.cfg = normalizeSsh(undefined);
    this.lastWant = null;
    this.chain = Promise.resolve();
  }

  capable() { return this.platform !== null; }

  _file(name) { return path.join(this.stateDir, name); }

  _wantText(cfg) {
    const lines = ['v=1', `enabled=${cfg.enabled ? 1 : 0}`];
    if (cfg.enabled) {
      lines.push(`from=${cfg.from}`, `listen=${this.tunnelIp}`);
      for (const k of cfg.keys) lines.push(`key=${k.line}`);
    }
    return lines.join('\n') + '\n';
  }

  /** features.ssh aus dem Config-Pull (roh). */
  apply(raw) {
    const cfg = normalizeSsh(raw);
    if (cfg.enabled && !usableIpv4(this.tunnelIp)) {
      logger.warn('ssh: no usable VPN address — SSH over GateControl stays off');
      cfg.enabled = false;
      cfg.keys = [];
    }
    this.cfg = cfg;
    if (!this.capable()) return this.chain;
    const text = this._wantText(cfg);
    // nach jedem Start einmal anwenden (sshd lauscht auf der VPN-Adresse: die gibt es erst mit dem Tunnel),
    // danach nur bei Änderung; nie eingeschaltet und nichts da: nichts schreiben
    if (text === this.lastWant) return this.chain;
    let existed = false;
    try { existed = fs.existsSync(this._file(WANT_FILE)); } catch { existed = false; }
    if (!cfg.enabled && !existed) { this.lastWant = text; return this.chain; }
    try {
      writeAtomic(this._file(WANT_FILE), text, 0o644);
    } catch (e) {
      logger.warn({ err: e.message }, 'ssh: ssh.want not written');
      return this.chain;
    }
    this.lastWant = text;
    logger.info({ enabled: cfg.enabled, keys: cfg.keys.map((k) => k.fp), platform: this.platform }, 'ssh: remote maintenance wish written');
    if (this.platform === 'rpi') {
      try { writeAtomic(this._file(FLAG_FILE), JSON.stringify({ ssh: true, at: new Date(this.now()).toISOString() }) + '\n', 0o644); } catch (e) {
        logger.warn({ err: e.message }, 'ssh: ssh-apply not written');
      }
      return this.chain;
    }
    // LXC: das Skript direkt, nacheinander
    const env = { GC_SSH_PLATFORM: 'lxc', GC_SSH_STATE_DIR: this.stateDir, GC_LIB: SCRIPT_LIB };
    this.chain = this.chain.then(() => this.run(env)).catch(() => {});
    return this.chain;
  }

  stop() {}

  _status() {
    if (!this.stateDir) return null;
    let fd = null;
    try {
      fd = fs.openSync(this._file(STATUS_FILE), 'r');
      if (fs.fstatSync(fd).size > STATUS_MAX) return null;
      const s = parseKv(fs.readFileSync(fd, 'utf8'));
      return s.v === '1' ? s : null;
    } catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* zu */ } }
  }

  /**
   * telemetry.features.ssh → null (keine Fähigkeit) | { enabled, state, platform, sshd, listen, ownKeys, applied, hostKey, error, at }
   *   state: off | pending (Wunsch noch nicht angewendet) | active | error
   */
  telemetry() {
    if (!this.capable()) return null;
    const s = this._status();
    const applied = s && s.applied ? s.applied.split(',').filter((x) => FP_RE.test(x)).slice(0, MAX_KEYS) : [];
    const hk = s && FP_RE.test(s.host_ed25519 || '') ? { alg: 'ssh-ed25519', sha256: s.host_ed25519.slice('SHA256:'.length) } : null;
    const error = s && ERRORS.has(s.error) ? s.error : null;
    const at = s && /^\d{1,12}$/.test(s.at || '') ? Number(s.at) * 1000 : null;
    let state = 'off';
    if (this.cfg.enabled) {
      const all = this.cfg.keys.every((k) => applied.includes(k.fp));
      if (error && !all) state = 'error';
      else state = all && s && s.enabled === '1' ? 'active' : 'pending';
    } else if (error) state = 'error';
    return {
      enabled: this.cfg.enabled, state, platform: this.platform,
      sshd: s && (s.sshd === 'active' || s.sshd === 'inactive') ? s.sshd : null,
      listen: s && ['vpn', 'all', 'off'].includes(s.listen) ? s.listen : null,
      ownKeys: s && /^\d{1,4}$/.test(s.own_keys || '') ? Number(s.own_keys) : null,
      applied, hostKey: hk, error, at,
    };
  }
}

module.exports = { RemoteSsh, normalizeSsh, fingerprintOf, usableIpv4, parseKv, nativeLxc, COMMENT, SCRIPT };
