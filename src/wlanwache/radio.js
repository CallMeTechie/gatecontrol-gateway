'use strict';

// Funk-Sensor „wlanwache“ (WLAN-Wächter Stufe 2, docs/wlanguard.md): reine Helfer ohne Seiteneffekte –
// Kanal/Frequenz, Zeilen von gc-wlanwache, `iw phy … info`, Stick-Erkennung über sysfs.

const fs = require('node:fs');
const path = require('node:path');

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
const IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;
const PHY_RE = /^phy\d{1,4}$/;

// USB-Kennungen bekannter Chips (Vendor:Product). Unbekannte Sticks heißen nach ihrem Treiber.
const CHIPS = Object.freeze({
  '148f:7601': 'MT7601U', '0e8d:7601': 'MT7601U', '2a5f:1000': 'MT7601U', '2955:0001': 'MT7601U', '2955:1001': 'MT7601U', '2a5f:1001': 'MT7601U',
  '0e8d:7610': 'MT7610U', '148f:7610': 'MT7610U', '148f:761a': 'MT7610U', '0e8d:7630': 'MT7610U', '2357:0105': 'MT7610U',
  '0e8d:7612': 'MT7612U', '0e8d:7632': 'MT7612U', '0e8d:7662': 'MT7612U', '2357:0137': 'MT7612U', '0846:9053': 'MT7612U',
  '148f:5370': 'RT5370', '148f:5372': 'RT5372', '148f:3070': 'RT3070', '148f:2870': 'RT2870', '148f:3572': 'RT3572',
  '0cf3:9271': 'AR9271', '0cf3:7015': 'AR7010', '0846:9030': 'AR9271', '13d3:3327': 'AR9271',
  '0e8d:7961': 'MT7921AU', '0e8d:7925': 'MT7925U',
});
// Treiber aus dem Linux-Kernel (sonst: „außerhalb des Kernels“, wenn das Modul als solches markiert ist)
const KERNEL_DRIVERS = new Set(['mt7601u', 'mt76x0u', 'mt76x2u', 'mt7921u', 'mt7925u', 'rt2800usb', 'rt73usb', 'ath9k_htc', 'carl9170', 'rtl8xxxu', 'rtw88_8822bu', 'rtw88_8821cu', 'rtw88_8723du', 'rtw89_8852bu', 'rtl8187', 'zd1211rw', 'brcmfmac', 'mwifiex_usb']);

function freqToChannel(f) {
  if (!Number.isInteger(f)) return null;
  if (f === 2484) return 14;
  if (f >= 2412 && f <= 2472) return (f - 2407) / 5;
  if (f >= 5160 && f <= 5885) return (f - 5000) / 5;
  return null;
}

function channelToFreq(ch) {
  if (!Number.isInteger(ch)) return null;
  if (ch >= 1 && ch <= 13) return 2407 + 5 * ch;
  if (ch === 14) return 2484;
  if (ch >= 32 && ch <= 177) return 5000 + 5 * ch;
  return null;
}

function bandOf(freq) {
  if (!Number.isInteger(freq)) return null;
  if (freq >= 2400 && freq < 2500) return '2.4';
  if (freq >= 5000 && freq < 5900) return '5';
  return null;
}

const int = (s) => (/^-?\d{1,9}$/.test(s) ? Number(s) : null);

/** SSID aus Hex → Text (nur druckbar, ≤ 32 Byte) oder null (verborgen/leer). */
function ssidOf(hex) {
  if (typeof hex !== 'string' || hex === '-' || !/^(?:[0-9a-f]{2}){1,32}$/.test(hex)) return null;
  const s = [...Buffer.from(hex, 'hex').toString('utf8')].filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f).join('').trim();
  return s ? s.slice(0, 32) : null;
}

/** Eine Zeile von gc-wlanwache → Datensatz oder null. */
function parseLine(line) {
  const p = String(line).trim().split(' ');
  switch (p[0]) {
    case 'B': {
      if (p.length !== 7 || !MAC_RE.test(p[1])) return null;
      const freq = int(p[2]);
      return { t: 'B', bssid: p[1], freq, ch: int(p[3]) || freqToChannel(freq), n: int(p[4]) || 0, rssi: int(p[5]) || null, ssid: ssidOf(p[6]), hidden: p[6] === '-' };
    }
    case 'D': {
      if (p.length !== 7 || !MAC_RE.test(p[1])) return null;
      const sub = int(p[2]);
      if (sub !== 10 && sub !== 12) return null;
      return { t: 'D', bssid: p[1], sub, n: int(p[3]) || 0, bcast: int(p[4]) || 0, rssi: int(p[5]) || null, reason: int(p[6]) || 0 };
    }
    case 'S':
      if (p.length !== 5 || !MAC_RE.test(p[1]) || !MAC_RE.test(p[2])) return null;
      return { t: 'S', bssid: p[1], sta: p[2], freq: int(p[3]), rssi: int(p[4]) || null };
    case 'T':
      if (p.length !== 3) return null;
      return { t: 'T', sec: int(p[1]), frames: int(p[2]) || 0 };
    case 'E':
      return { t: 'E', step: (p[1] || '').slice(0, 16), errno: int(p[2] || '') };
    default:
      return null;
  }
}

/**
 * `iw phy <phy> info` → { monitor, bands: '2.4' | '5' | '2.4+5' | null, freqs: [MHz] } (nur nicht
 * gesperrte Frequenzen; „(disabled)“ und „(no IR)“ zählen für das passive Lauschen mit).
 */
function parsePhyInfo(text) {
  const lines = String(text || '').split('\n');
  let modes = false;
  let monitor = false;
  const freqs = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (/^Supported interface modes:/.test(line)) { modes = true; continue; }
    if (modes) {
      const m = /^\* (.+)$/.exec(line);
      if (m) { if (m[1].trim().toLowerCase() === 'monitor') monitor = true; continue; }
      modes = false;
    }
    const f = /^\* (\d{4})(?:\.\d+)? MHz\b(.*)$/.exec(line);
    if (f && !/disabled/.test(f[2])) freqs.add(Number(f[1]));
  }
  const list = [...freqs].filter((x) => bandOf(x)).sort((a, b) => a - b);
  const has24 = list.some((x) => bandOf(x) === '2.4');
  const has5 = list.some((x) => bandOf(x) === '5');
  return { monitor, bands: has24 && has5 ? '2.4+5' : has24 ? '2.4' : has5 ? '5' : null, freqs: list };
}

function readTrim(file, max = 64) {
  try { return fs.readFileSync(file, 'utf8').slice(0, max).trim(); } catch { return null; }
}

/**
 * USB-WLAN-Sticks laut sysfs (eingebautes WLAN des Pi und PCIe-Karten zählen nicht):
 * → [{ phy, iface, usbId, chip, driver, external }]
 */
function detectSticks(sysRoot = '/sys') {
  const base = path.join(sysRoot, 'class', 'ieee80211');
  let phys = [];
  try { phys = fs.readdirSync(base).filter((p) => PHY_RE.test(p)).sort(); } catch { return []; }
  const out = [];
  for (const phy of phys) {
    const dev = path.join(base, phy, 'device');
    let real;
    try { real = fs.realpathSync(dev); } catch { continue; }
    if (!/\/usb\d+\//.test(real)) continue;
    let driver = null;
    try { driver = path.basename(fs.realpathSync(path.join(dev, 'driver'))); } catch { driver = null; }
    const parent = path.dirname(real);
    const vid = readTrim(path.join(parent, 'idVendor'), 8);
    const pid = readTrim(path.join(parent, 'idProduct'), 8);
    const usbId = vid && pid && /^[0-9a-f]{4}$/.test(vid) && /^[0-9a-f]{4}$/.test(pid) ? `${vid}:${pid}` : null;
    let ifaces = [];
    try { ifaces = fs.readdirSync(path.join(dev, 'net')).filter((n) => IFACE_RE.test(n)).sort(); } catch { ifaces = []; }
    // außerhalb des Kernels gebaut: das Modul trägt den Taint „O“
    const taint = driver ? readTrim(path.join(sysRoot, 'module', driver, 'taint'), 16) : null;
    const external = !!(taint && taint.includes('O')) || (!!driver && !KERNEL_DRIVERS.has(driver) && /^(8|rtl88|88)/.test(driver));
    out.push({
      phy, iface: ifaces[0] || null, usbId,
      chip: (usbId && CHIPS[usbId]) || (driver ? driver.toUpperCase().slice(0, 24) : 'USB-WLAN'),
      driver: driver && /^[A-Za-z0-9_-]{1,32}$/.test(driver) ? driver : null,
      external,
    });
  }
  return out;
}

/** Gleicher Access Point (weitere Netze desselben Geräts, z. B. Gäste): Adresse bis auf das letzte Byte gleich. */
function sameRadio(a, b) {
  if (!MAC_RE.test(a) || !MAC_RE.test(b) || a === b) return false;
  const x = a.split(':').map((h) => parseInt(h, 16));
  const y = b.split(':').map((h) => parseInt(h, 16));
  // das lokal verwaltete Bit des ersten Bytes setzen Hersteller für die weiteren Netze oft
  if ((x[0] & 0xfd) !== (y[0] & 0xfd)) return false;
  for (let i = 1; i < 5; i++) if (x[i] !== y[i]) return false;
  return true;
}

module.exports = { MAC_RE, IFACE_RE, PHY_RE, CHIPS, freqToChannel, channelToFreq, bandOf, ssidOf, parseLine, parsePhyInfo, detectSticks, sameRadio };
