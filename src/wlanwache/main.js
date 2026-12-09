'use strict';

// Einstieg des Dienstes „wlanwache“ (Funk-Sensor des WLAN-Wächters, docs/wlanguard.md) – eigener
// Container mit dem Gateway-Image, nur NET_ADMIN (Monitor-Modus, Kanal per nl80211) und NET_RAW
// (AF_PACKET), Host-Netz, schreibgeschützt. Gesteuert über das Volume wlan-ctl (/gc-wlan):
//
//   sensor.json   ← Gateway: { enabled, iface, bssids, channel, sensitivity, stations, scan }
//   state.json    → Gateway: Zustand (alle 2 s und bei Änderung, Feld `at`)
//   events/*.json → Gateway: Ereignisse deauth, channel, sensor_down, sensor_up (das Gateway holt
//                   sie ab, puffert sie und meldet sie dem Server)
//
// Es werden keine Frames gespeichert: gc-wlanwache gibt nur Zähler je Sekunde aus.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { execFile, spawn } = require('node:child_process');
const { Sensor } = require('./sensor');
const radio = require('./radio');

const CTL = process.env.GC_WLAN_CTL || '/gc-wlan';
const CAPTURE = process.env.GC_WLANWACHE_BIN || '/usr/local/bin/gc-wlanwache';
const MAX_EVENT_FILES = 500;
const STATE_EVERY_MS = 2_000;

function log(msg, extra) {
  // eine Zeile JSON wie pino, ohne Abhängigkeit
  process.stdout.write(JSON.stringify({ level: 30, time: Date.now(), name: 'wlanwache', msg, ...(extra || {}) }) + '\n');
}

function run(cmd, args, timeout = 8_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args[0]}: ${(stderr || err.message).toString().trim().slice(0, 200)}`));
      else resolve(stdout.toString());
    });
  });
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const sys = {
  sticks: () => radio.detectSticks('/sys'),
  phyInfo: (phy) => {
    if (!radio.PHY_RE.test(phy)) return Promise.reject(new Error('phy'));
    return run('iw', ['phy', phy, 'info']);
  },
  parsePhy: radio.parsePhyInfo,
  parseLine: radio.parseLine,
  async monitor(iface) {
    if (!radio.IFACE_RE.test(iface)) throw new Error('iface');
    await run('ip', ['link', 'set', 'dev', iface, 'down']);
    await run('iw', ['dev', iface, 'set', 'type', 'monitor']);
    await run('ip', ['link', 'set', 'dev', iface, 'up']);
  },
  tune(iface, freq) {
    if (!radio.IFACE_RE.test(iface) || !Number.isInteger(freq)) return Promise.reject(new Error('tune'));
    return run('iw', ['dev', iface, 'set', 'freq', String(freq)]);
  },
  capture(iface, stations) {
    const args = ['-i', iface];
    const sta = (stations || []).filter((m) => radio.MAC_RE.test(m));
    if (sta.length) args.push('-s', sta.join(','));
    const child = spawn(CAPTURE, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: child.stdout });
    let onLine = () => {};
    let onExit = () => {};
    rl.on('line', (l) => onLine(l));
    child.stderr.on('data', (d) => log('gc-wlanwache', { stderr: d.toString().slice(0, 200) }));
    child.on('exit', (code) => onExit(code));
    child.on('error', (e) => { log('gc-wlanwache not started', { err: e.message }); onExit(2); });
    return {
      onLine(fn) { onLine = fn; },
      onExit(fn) { onExit = fn; },
      kill() { try { child.kill('SIGTERM'); } catch (_e) { /* weg */ } },
    };
  },
};

const out = {
  event(ev) {
    const dir = path.join(CTL, 'events');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.readdirSync(dir).length >= MAX_EVENT_FILES) { log('event dropped: queue full', { kind: ev.kind }); return; }
    writeAtomic(path.join(dir, `${Date.now()}-${ev.id}.json`), JSON.stringify(ev));
    log('event', { kind: ev.kind, reason: ev.reason, frames: ev.frames, channel: ev.channel || ev.to });
  },
};

function readCfg() {
  try {
    const st = fs.statSync(path.join(CTL, 'sensor.json'));
    if (st.size > 16 * 1024) return null;
    return JSON.parse(fs.readFileSync(path.join(CTL, 'sensor.json'), 'utf8'));
  } catch { return null; }
}

function main() {
  const sensor = new Sensor({ sys, out });
  let lastCfg = null;
  let lastState = 0;
  let lastText = '';
  const tick = async () => {
    const raw = readCfg();
    const text = JSON.stringify(raw);
    if (text !== lastCfg) { lastCfg = text; sensor.configure(raw); log('settings', { enabled: !!(raw && raw.enabled) }); }
    try { await sensor.step(); } catch (e) { log('step failed', { err: e.message }); }
    const snap = sensor.snapshot();
    const s = JSON.stringify({ ...snap, at: 0 });
    if (s !== lastText || Date.now() - lastState >= STATE_EVERY_MS) {
      try { writeAtomic(path.join(CTL, 'state.json'), JSON.stringify(snap)); lastState = Date.now(); lastText = s; } catch (e) { log('state not written', { err: e.message }); }
    }
  };
  const timer = setInterval(tick, 1_000);
  tick();
  const stop = () => { clearInterval(timer); sensor._stopAll('off'); setTimeout(() => process.exit(0), 200); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log('started', { ctl: CTL });
}

if (require.main === module) main();

module.exports = { sys, readCfg };
