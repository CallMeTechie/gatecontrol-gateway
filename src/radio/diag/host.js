'use strict';

// Was das Gateway am eigenen Rechner messen kann (docs/radio.md „Zigbee-Diagnose“):
//
//   USB 3        /sys/bus/usb/devices/<port>/speed ≥ 5000 (Mbit/s), ohne Hubs – USB 3 strahlt im 2,4-GHz-Band
//   Unterspannung Raspberry Pi: get_throttled der Firmware (sysfs, Bits 0 = jetzt, 16 = seit dem Start)
//                oder hwmon „rpi_volt“ (in0_lcrit_alarm). Beides liest der Container ohne zusätzliche
//                Rechte; fehlt beides (andere Rechner, ältere Kernel) → null = „nicht messbar“.
//   eigenes WLAN Band/Kanal der WLAN-Schnittstelle (iw dev <if> link), ob das Heimnetz darüber läuft
//   WLAN-Scan    iw dev <if> scan (NET_ADMIN hat das Gateway schon), bei „busy“ die letzte Liste des
//                Systems (scan dump). Nur 2,4 GHz, nur Kanal, Breite und Stärke – Netznamen und
//                Adressen werden gelesen, aber sofort verworfen und nie gespeichert oder gemeldet.
//                Schnittstellen im Monitor-Modus (Funk-Sensor wlanwache) werden nicht angefasst,
//                abgeschaltete Schnittstellen nicht eingeschaltet.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { clean } = require('../detect');

const IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;
const USB_PORT_RE = /^\d+-\d+(\.\d+)*$/;
const MAX_USB = 32;
const MAX_NETWORKS = 60;
const SCAN_TIMEOUT_MS = 20_000;

function readSmall(file, max = 4096) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

function list(dir) { try { return fs.readdirSync(dir); } catch { return null; } }

/** USB-3-Geräte (ohne Hubs): [{ name, port, speed }] oder null (kein USB im System sichtbar). */
function usb3Devices(sysRoot = '/sys') {
  const base = path.join(sysRoot, 'bus', 'usb', 'devices');
  const names = list(base);
  if (!names) return null;
  const out = [];
  for (const n of names.sort()) {
    if (!USB_PORT_RE.test(n)) continue;
    const dir = path.join(base, n);
    const speed = Number((readSmall(path.join(dir, 'speed'), 32) || '').trim());
    if (!Number.isFinite(speed) || speed < 5000) continue;
    if ((readSmall(path.join(dir, 'bDeviceClass'), 16) || '').trim() === '09') continue;   // Hub
    const name = clean(readSmall(path.join(dir, 'product'), 256) || '', 48)
      || clean(readSmall(path.join(dir, 'manufacturer'), 256) || '', 48) || null;
    out.push({ name, port: n, speed });
    if (out.length >= MAX_USB) break;
  }
  return out;
}

/** Datei get_throttled der Pi-Firmware suchen (Pi 3/4: soc:firmware, Pi 5: anderer Elternknoten). */
function throttledFile(sysRoot = '/sys') {
  const fixed = path.join(sysRoot, 'devices', 'platform', 'soc', 'soc:firmware', 'get_throttled');
  if (readSmall(fixed, 64) !== null) return fixed;
  const plat = path.join(sysRoot, 'devices', 'platform');
  for (const a of list(plat) || []) {
    if (!/^[A-Za-z0-9@:._-]{1,64}$/.test(a)) continue;
    for (const b of list(path.join(plat, a)) || []) {
      if (!/firmware$/.test(b) || !/^[A-Za-z0-9@:._-]{1,64}$/.test(b)) continue;
      const f = path.join(plat, a, b, 'get_throttled');
      if (readSmall(f, 64) !== null) return f;
    }
  }
  return null;
}

/** hwmon „rpi_volt“ → Datei in0_lcrit_alarm oder null. */
function voltAlarmFile(sysRoot = '/sys') {
  const base = path.join(sysRoot, 'class', 'hwmon');
  for (const n of list(base) || []) {
    if (!/^hwmon\d{1,3}$/.test(n)) continue;
    if ((readSmall(path.join(base, n, 'name'), 64) || '').trim() !== 'rpi_volt') continue;
    const f = path.join(base, n, 'in0_lcrit_alarm');
    if (readSmall(f, 16) !== null) return f;
  }
  return null;
}

/** Unterspannung: { now, sinceBoot, source } oder null (nicht messbar). */
function undervoltage(sysRoot = '/sys') {
  const t = throttledFile(sysRoot);
  if (t) {
    const raw = (readSmall(t, 64) || '').trim();
    const v = /^(0x)?[0-9a-f]{1,8}$/i.test(raw) ? parseInt(raw.replace(/^0x/i, ''), 16) : NaN;
    if (Number.isFinite(v)) return { now: (v & 0x1) !== 0, sinceBoot: (v & 0x10000) !== 0, source: 'firmware' };
  }
  const h = voltAlarmFile(sysRoot);
  if (h) {
    const raw = (readSmall(h, 16) || '').trim();
    if (raw === '0' || raw === '1') return { now: raw === '1', sinceBoot: null, source: 'hwmon' };
  }
  return null;
}

/** WLAN-Schnittstellen: [{ iface, usb, monitor, up }] (eingebaute zuerst). */
function wifiInterfaces(sysRoot = '/sys') {
  const base = path.join(sysRoot, 'class', 'net');
  const out = [];
  for (const n of list(base) || []) {
    if (!IFACE_RE.test(n)) continue;
    const dir = path.join(base, n);
    if (!fs.existsSync(path.join(dir, 'wireless')) && !fs.existsSync(path.join(dir, 'phy80211'))) continue;
    let usb = false;
    try { usb = /\/usb\d*\//.test(fs.realpathSync(path.join(dir, 'device'))); } catch { /* kein Gerät */ }
    const type = (readSmall(path.join(dir, 'type'), 16) || '').trim();
    const oper = (readSmall(path.join(dir, 'operstate'), 32) || '').trim();
    const flags = parseInt((readSmall(path.join(dir, 'flags'), 32) || '0').trim(), 16);
    out.push({ iface: n, usb, monitor: type === '803', up: (Number.isFinite(flags) && (flags & 1) === 1) || oper === 'up' });
  }
  return out.sort((a, b) => Number(a.usb) - Number(b.usb) || a.iface.localeCompare(b.iface));
}

function freqToChannel(f) {
  if (f === 2484) return 14;
  if (f >= 2412 && f <= 2472) return (f - 2407) / 5;
  if (f >= 5160 && f <= 5885) return (f - 5000) / 5;
  if (f >= 5955 && f <= 7115) return (f - 5950) / 5;
  return null;
}
function bandOf(f) {
  if (f >= 2400 && f < 2500) return '2.4';
  if (f >= 5000 && f < 5925) return '5';
  if (f >= 5925 && f < 7200) return '6';
  return null;
}

/**
 * Ausgabe von `iw dev <if> scan` → [{ ch, width, signal }] nur 2,4 GHz. Netzname und Adresse
 * stehen in der Ausgabe, werden hier aber nicht übernommen.
 */
function parseScan(text) {
  const out = [];
  let cur = null;
  const done = () => {
    if (cur && cur.freq && bandOf(cur.freq) === '2.4' && Number.isFinite(cur.signal)) {
      const ch = cur.primary || freqToChannel(cur.freq);
      if (Number.isInteger(ch) && ch >= 1 && ch <= 14) out.push({ ch, width: cur.width40 ? 40 : 20, signal: Math.round(cur.signal), ...(cur.width40 ? { sec: cur.sec } : {}) });
    }
  };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (/^BSS [0-9a-f:]{17}/i.test(raw)) { done(); cur = { freq: null, signal: NaN, primary: null, width40: false, sec: null }; continue; }
    if (!cur) continue;
    let m;
    if ((m = /^freq:\s*([0-9]{4})(\.[0-9]+)?/.exec(line))) cur.freq = Number(m[1]);
    else if ((m = /^signal:\s*(-?[0-9]{1,3}(\.[0-9]+)?)\s*dBm/.exec(line))) cur.signal = Number(m[1]);
    else if ((m = /^DS Parameter set:\s*channel\s+([0-9]{1,2})/.exec(line))) cur.primary = cur.primary || Number(m[1]);
    else if ((m = /primary channel:\s*([0-9]{1,2})/.exec(line))) cur.primary = Number(m[1]);
    else if ((m = /secondary channel offset:\s*(above|below)/.exec(line))) { cur.width40 = true; cur.sec = m[1]; }
  }
  done();
  return out.sort((a, b) => b.signal - a.signal).slice(0, MAX_NETWORKS);
}

/** `iw dev <if> link` → { band, channel } oder null (nicht verbunden). */
function parseLink(text) {
  const m = /^\s*freq:\s*([0-9]{4})/m.exec(String(text || ''));
  if (!m || /Not connected/i.test(text)) return null;
  const f = Number(m[1]);
  return { band: bandOf(f), channel: freqToChannel(f) };
}

/** Netze je WLAN-Kanal: [{ ch, count, strongest }] (1…13, nur belegte). */
function perChannel(networks) {
  const map = new Map();
  for (const n of networks) {
    const e = map.get(n.ch) || { ch: n.ch, count: 0, strongest: -200 };
    e.count++;
    e.strongest = Math.max(e.strongest, n.signal);
    map.set(n.ch, e);
  }
  return [...map.values()].sort((a, b) => a.ch - b.ch);
}

function runIw(args, timeout = SCAN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile('iw', args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || err.message).trim().slice(0, 160)), { busy: /busy|-16/i.test(String(stderr || '')) }));
      else resolve(String(stdout));
    });
  });
}

/**
 * WLAN der Umgebung messen. → { at, iface, source, own, perChannel, networks } oder
 * { error: 'no_wifi', reason: no_interface | interface_down | scan_failed }.
 */
async function scanWifi({ sysRoot = '/sys', run = runIw, now = Date.now, skip = [] } = {}) {
  const cands = wifiInterfaces(sysRoot).filter((w) => !w.monitor && !skip.includes(w.iface));
  if (!cands.length) return { error: 'no_wifi', reason: 'no_interface' };
  const w = cands.find((x) => x.up) || null;
  if (!w) return { error: 'no_wifi', reason: 'interface_down' };
  let text = null;
  try { text = await run(['dev', w.iface, 'scan']); } catch (e) {
    // NetworkManager/wpa_supplicant sucht gerade selbst: dessen letzte Liste nehmen
    try { text = await run(['dev', w.iface, 'scan', 'dump']); } catch { text = null; }
    if (!text && !e.busy) return { error: 'no_wifi', reason: 'scan_failed' };
  }
  if (text === null) return { error: 'no_wifi', reason: 'scan_failed' };
  let own = null;
  try { own = parseLink(await run(['dev', w.iface, 'link'], 5_000)); } catch { own = null; }
  const networks = parseScan(text);
  return { at: new Date(now()).toISOString(), iface: w.iface, source: w.usb ? 'usb' : 'builtin', own, perChannel: perChannel(networks), networks: networks.map(({ ch, width, signal }) => ({ ch, width, signal })), raw: networks };
}

module.exports = { usb3Devices, undervoltage, throttledFile, wifiInterfaces, parseScan, parseLink, perChannel, scanWifi, freqToChannel, bandOf };
