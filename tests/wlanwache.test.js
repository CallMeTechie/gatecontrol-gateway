'use strict';
// WLAN-Wächter, Stufe 2 – Funk-Sensor „wlanwache“ (docs/wlanguard.md): gc-wlanwache mit aufgezeichneten
// (synthetischen) Frames, Helfer, Schwellwerte je Empfindlichkeit, Fälschungs-Hinweis, Kanal folgen,
// Suche nach den eigenen Netzen, Watchdog (Stick abgezogen → sensor_down, zurück → sensor_up).
// Alle Adressen sind erfunden (aa:bb:cc:00:00:xx).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const radio = require('../src/wlanwache/radio');
const { Analyzer, THRESHOLDS } = require('../src/wlanwache/analyzer');
const { Sensor, NO_BEACON_MS } = require('../src/wlanwache/sensor');
const { normalizeSensor } = require('../src/wlanguard/config');

const AP = 'aa:bb:cc:00:00:01';      // eigenes Netz „Heimnetz“, 2,4 GHz, Kanal 6
const GUEST = 'aa:bb:cc:00:00:03';   // „Gäste“ am selben AP
const NEIGH = 'aa:bb:cc:00:01:99';   // fremdes Netz (anderer AP)
const CAM1 = 'aa:bb:cc:00:00:11';
const CAM2 = 'aa:bb:cc:00:00:12';
const BC = 'ff:ff:ff:ff:ff:ff';

const IW_MT7601U = `Wiphy phy1
	max # scan SSIDs: 4
	Supported interface modes:
		 * IBSS
		 * managed
		 * AP
		 * monitor
	Band 1:
		Frequencies:
${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((c) => `			* ${2407 + 5 * c}.0 MHz [${c}] (20.0 dBm)`).join('\n')}
			* 2484.0 MHz [14] (disabled)
	Supported commands:
		 * new_interface
`;
const IW_NO_MONITOR = IW_MT7601U.replace('\t\t * monitor\n', '');

// ─── Frames bauen (Radiotap + 802.11) ───────────────────────────────────
const mac = (m) => Buffer.from(m.split(':').map((h) => parseInt(h, 16)));
function rtap(freq, rssi, flags = 0, extPresent = false) {
  const words = extPresent ? 2 : 1;
  const base = 4 + 4 * words;           // Version, Pad, Länge, present-Wörter
  const len = base + 1 + (base + 1) % 2 + 4 + 1;
  const b = Buffer.alloc(len);
  b.writeUInt16LE(len, 2);
  b.writeUInt32LE(((1 << 1) | (1 << 3) | (1 << 5) | (extPresent ? 0x80000000 : 0)) >>> 0, 4);
  if (extPresent) b.writeUInt32LE(0, 8);
  let o = base;
  b[o] = flags; o += 1;
  o += o % 2;
  b.writeUInt16LE(freq, o); b.writeUInt16LE(0x00a0, o + 2); o += 4;
  b.writeInt8(rssi, o);
  return b;
}
function hdr(fc, a1, a2, a3) {
  const h = Buffer.alloc(24);
  h.writeUInt16LE(fc, 0);
  mac(a1).copy(h, 4); mac(a2).copy(h, 10); mac(a3).copy(h, 16);
  return h;
}
function beacon(bssid, ssid, ch, freq, rssi) {
  const body = Buffer.concat([Buffer.alloc(12), Buffer.from([0, Buffer.byteLength(ssid)]), Buffer.from(ssid), Buffer.from([3, 1, ch])]);
  return Buffer.concat([rtap(freq, rssi), hdr(8 << 4, BC, bssid, bssid), body]);
}
function deauth(sub, a1, a2, bssid, freq, rssi, reason, flags = 0) {
  const r = Buffer.alloc(2); r.writeUInt16LE(reason, 0);
  const fcs = flags & 0x10 ? Buffer.alloc(4) : Buffer.alloc(0);
  return Buffer.concat([rtap(freq, rssi, flags), hdr(sub << 4, a1, a2, bssid), r, fcs]);
}
function dataFrame(toAp, sta, bssid, freq, rssi) {
  const fc = (2 << 2) | (toAp ? 0x100 : 0x200);
  return Buffer.concat([rtap(freq, rssi, 0, true), toAp ? hdr(fc, bssid, sta, bssid) : hdr(fc, sta, bssid, bssid), Buffer.alloc(8)]);
}
function pcap(records) {
  const g = Buffer.alloc(24);
  g.writeUInt32LE(0xa1b2c3d4, 0); g.writeUInt16LE(2, 4); g.writeUInt16LE(4, 6); g.writeUInt32LE(65535, 16); g.writeUInt32LE(127, 20);
  const parts = [g];
  for (const [sec, frame] of records) {
    const r = Buffer.alloc(16);
    r.writeUInt32LE(sec, 0); r.writeUInt32LE(frame.length, 8); r.writeUInt32LE(frame.length, 12);
    parts.push(r, frame);
  }
  return Buffer.concat(parts);
}

describe('gc-wlanwache (aufgezeichnete Frames)', () => {
  let dir = null;
  let bin = process.env.GC_WLANWACHE_BIN || null;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlw-'));
    if (bin) return;
    for (const cc of ['cc', 'gcc']) {
      try { execFileSync(cc, ['-O2', '-Wall', '-o', path.join(dir, 'gc-wlanwache'), path.join(__dirname, '..', 'native', 'gc-wlanwache.c')], { stdio: 'pipe' }); bin = path.join(dir, 'gc-wlanwache'); break; } catch { /* nächster */ }
    }
  });
  after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  const run = (records, extra = []) => {
    const f = path.join(dir, `t${Math.random().toString(16).slice(2)}.pcap`);
    fs.writeFileSync(f, pcap(records));
    return execFileSync(bin, ['-r', f, ...extra], { encoding: 'utf8' }).trim().split('\n').map(radio.parseLine);
  };

  it('zählt Beacons, Deauth/Disassoc je BSSID und Sekunde; Broadcast, Grund, Signal; falsche Prüfsumme fällt weg', (t) => {
    if (!bin) return t.skip('kein C-Compiler');
    const recs = [
      [100, beacon(AP, 'Heimnetz', 6, 2437, -48)],
      [100, beacon(AP, 'Heimnetz', 6, 2437, -50)],
      [100, beacon(NEIGH, 'Nachbar', 6, 2437, -80)],
      [100, deauth(12, BC, AP, AP, 2437, -70, 7)],
      [100, deauth(12, BC, AP, AP, 2437, -72, 7, 0x10)],
      [100, deauth(12, CAM1, AP, AP, 2437, -71, 7)],
      [100, deauth(10, AP, CAM1, AP, 2437, -60, 8)],
      [100, deauth(12, BC, AP, AP, 2437, -70, 7, 0x40)],
      [101, deauth(12, BC, AP, AP, 2437, -70, 7)],
    ];
    const out = run(recs);
    const s100 = out.slice(0, out.findIndex((r) => r.t === 'T') + 1);
    const b = s100.find((r) => r.t === 'B' && r.bssid === AP);
    assert.deepEqual({ n: b.n, ch: b.ch, freq: b.freq, rssi: b.rssi, ssid: b.ssid }, { n: 2, ch: 6, freq: 2437, rssi: -49, ssid: 'Heimnetz' });
    assert.ok(s100.find((r) => r.t === 'B' && r.bssid === NEIGH));
    const d = s100.find((r) => r.t === 'D' && r.sub === 12);
    assert.deepEqual({ n: d.n, bcast: d.bcast, reason: d.reason, rssi: d.rssi }, { n: 3, bcast: 2, reason: 7, rssi: -71 });
    const dis = s100.find((r) => r.t === 'D' && r.sub === 10);
    assert.deepEqual({ bssid: dis.bssid, n: dis.n, bcast: dis.bcast, reason: dis.reason }, { bssid: AP, n: 1, bcast: 0, reason: 8 });
    assert.deepEqual(s100[s100.length - 1], { t: 'T', sec: 100, frames: 8 });
    const s101 = out.slice(s100.length);
    assert.equal(s101.find((r) => r.t === 'D').n, 1);
    assert.equal(s101[s101.length - 1].sec, 101);
  });

  it('Datenframes nur mit Geräteliste (-s), nur das Paar Gerät ↔ AP, einmal je Sekunde', (t) => {
    if (!bin) return t.skip('kein C-Compiler');
    const recs = [[5, dataFrame(true, CAM1, AP, 2437, -55)], [5, dataFrame(false, CAM1, AP, 2437, -50)], [5, dataFrame(true, CAM2, NEIGH, 2437, -60)]];
    assert.equal(run(recs).filter((r) => r.t === 'S').length, 0, 'ohne Liste keine Datenframes');
    const s = run(recs, ['-s', CAM1]).filter((r) => r.t === 'S');
    assert.deepEqual(s.map((r) => [r.bssid, r.sta]), [[AP, CAM1]]);
  });

  it('falsche Datei → Fehlerzeile', (t) => {
    if (!bin) return t.skip('kein C-Compiler');
    const f = path.join(dir, 'kaputt.pcap');
    fs.writeFileSync(f, Buffer.from('nicht pcap'));
    assert.throws(() => execFileSync(bin, ['-r', f], { stdio: 'pipe' }));
  });
});

describe('Helfer', () => {
  it('Kanal ↔ Frequenz, Band', () => {
    assert.equal(radio.freqToChannel(2412), 1);
    assert.equal(radio.freqToChannel(2484), 14);
    assert.equal(radio.freqToChannel(5180), 36);
    assert.equal(radio.channelToFreq(6), 2437);
    assert.equal(radio.channelToFreq(36), 5180);
    assert.equal(radio.channelToFreq(0), null);
    assert.equal(radio.bandOf(2437), '2.4');
    assert.equal(radio.bandOf(5180), '5');
  });

  it('Zeilen prüfen; Netzname nur druckbar, verborgen = null', () => {
    assert.equal(radio.parseLine('B nicht-mac 2437 6 1 -40 -'), null);
    assert.equal(radio.parseLine('D aa:bb:cc:00:00:01 9 1 0 -40 7'), null, 'nur Subtyp 10/12');
    assert.equal(radio.parseLine(`B ${AP} 2437 6 1 -40 -`).ssid, null);
    assert.equal(radio.parseLine(`B ${AP} 2437 6 1 -40 ${Buffer.from('A\u0001B').toString('hex')}`).ssid, 'AB');
    assert.deepEqual(radio.parseLine('T 7 3'), { t: 'T', sec: 7, frames: 3 });
    assert.equal(radio.parseLine('X'), null);
  });

  it('iw phy info: Monitor-Modus und Bänder', () => {
    const a = radio.parsePhyInfo(IW_MT7601U);
    assert.equal(a.monitor, true);
    assert.equal(a.bands, '2.4');
    assert.equal(a.freqs.length, 13, 'Kanal 14 gesperrt');
    assert.equal(radio.parsePhyInfo(IW_NO_MONITOR).monitor, false);
    const dual = radio.parsePhyInfo(IW_MT7601U.replace('\tSupported commands', '\tBand 2:\n\t\tFrequencies:\n\t\t\t* 5180.0 MHz [36] (20.0 dBm)\n\tSupported commands'));
    assert.equal(dual.bands, '2.4+5');
  });

  it('Stick-Erkennung über sysfs: nur USB, Chip aus der USB-Kennung, Treiber im Kernel oder außerhalb', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wlw-sys-'));
    try {
      const usbDev = path.join(root, 'devices/platform/soc/usb1/1-1/1-1.3');
      const intf = path.join(usbDev, '1-1.3:1.0');
      fs.mkdirSync(path.join(intf, 'net', 'wlan1'), { recursive: true });
      fs.writeFileSync(path.join(usbDev, 'idVendor'), '148f\n');
      fs.writeFileSync(path.join(usbDev, 'idProduct'), '7601\n');
      fs.mkdirSync(path.join(root, 'bus/usb/drivers/mt7601u'), { recursive: true });
      fs.symlinkSync(path.join(root, 'bus/usb/drivers/mt7601u'), path.join(intf, 'driver'));
      const sdio = path.join(root, 'devices/platform/soc/mmc1/mmc1:0001');
      fs.mkdirSync(path.join(sdio, 'net', 'wlan0'), { recursive: true });
      fs.mkdirSync(path.join(root, 'class/ieee80211/phy0'), { recursive: true });
      fs.mkdirSync(path.join(root, 'class/ieee80211/phy1'), { recursive: true });
      fs.symlinkSync(sdio, path.join(root, 'class/ieee80211/phy0/device'));
      fs.symlinkSync(intf, path.join(root, 'class/ieee80211/phy1/device'));
      let list = radio.detectSticks(root);
      assert.equal(list.length, 1, 'das eingebaute WLAN zählt nicht');
      assert.deepEqual(list[0], { phy: 'phy1', iface: 'wlan1', usbId: '148f:7601', chip: 'MT7601U', driver: 'mt7601u', external: false });
      fs.mkdirSync(path.join(root, 'module/mt7601u'), { recursive: true });
      fs.writeFileSync(path.join(root, 'module/mt7601u/taint'), 'O\n');
      list = radio.detectSticks(root);
      assert.equal(list[0].external, true);
      assert.deepEqual(radio.detectSticks(path.join(root, 'fehlt')), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('weitere Netze desselben APs', () => {
    assert.equal(radio.sameRadio(AP, GUEST), true);
    assert.equal(radio.sameRadio(AP, '02:bb:cc:00:00:07'), false);
    assert.equal(radio.sameRadio('a8:bb:cc:00:00:01', 'aa:bb:cc:00:00:05'), true, 'lokal verwaltetes Bit');
    assert.equal(radio.sameRadio(AP, AP), false);
  });

  it('Einstellungen werden geprüft', () => {
    const c = normalizeSensor({ enabled: true, iface: 'wlan1; rm', bssids: ['AA-BB-CC-00-00-01', 'x'], channel: 99, sensitivity: 'paranoid', scan: -1 });
    assert.deepEqual(c, { enabled: true, iface: 'auto', bssids: [AP], channel: 'follow', sensitivity: 'medium', stations: [], scan: 0, restart: 0 });
    assert.equal(normalizeSensor({ channel: 11 }).channel, 11);
    assert.equal(normalizeSensor(undefined).enabled, false);
  });
});

describe('Häufung (Analyzer)', () => {
  const feed = (a, sec, n, bcast, { rssi = -70, reason = 7, bssid = AP } = {}) => {
    a.deauthSeen({ bssid, n, bcast, rssi, reason }, sec);
    return a.tick(sec, 6);
  };

  for (const [level, th] of Object.entries(THRESHOLDS)) {
    it(`Empfindlichkeit ${level}: ab ${th.frames} Frames oder ${th.broadcast} an Broadcast in 10 s`, () => {
      let a = new Analyzer({ sensitivity: level });
      a.setOwn([AP]);
      assert.deepEqual(feed(a, 1, th.frames - 1, 0), []);
      const ev = feed(a, 2, 1, 0);
      assert.equal(ev.length, 1);
      assert.equal(ev[0].frames, th.frames);
      a = new Analyzer({ sensitivity: level });
      a.setOwn([AP]);
      assert.equal(feed(a, 1, th.broadcast, th.broadcast).length, 1);
    });
  }

  it('Roaming: einzelne Deauths mit Grund 3/8 bleiben unter jeder Schwelle; fremde BSSIDs zählen nicht', () => {
    const a = new Analyzer({ sensitivity: 'high' });
    a.setOwn([AP]);
    for (let s = 0; s < 600; s += 30) assert.deepEqual(feed(a, s, 1, 0, { reason: s % 60 ? 3 : 8, rssi: -50 }), []);
    assert.deepEqual(feed(a, 700, 500, 500, { bssid: NEIGH }), []);
    assert.equal(a.lastHour(700), 20);
  });

  it('Fenster gleitet: alte Sekunden fallen heraus', () => {
    const a = new Analyzer();
    a.setOwn([AP]);
    assert.deepEqual(feed(a, 1, 15, 0), []);
    assert.deepEqual(feed(a, 11, 15, 0), [], 'Sekunde 1 liegt nicht mehr im Fenster');
  });

  it('Fälschung: Deauths ≥ 15 dB neben den Beacons → spoofed, sonst nicht', () => {
    const a = new Analyzer();
    a.setOwn([AP]);
    for (let s = 0; s < 5; s++) a.beaconSeen({ bssid: AP, rssi: -48, ch: 6, freq: 2437 }, s);
    const ev = feed(a, 5, 412, 380, { rssi: -71 })[0];
    assert.deepEqual({ spoofed: ev.spoofed, beaconRssi: ev.beaconRssi, rssi: ev.rssi, broadcast: ev.broadcast, reason: ev.reason, channel: ev.channel, windowSec: ev.windowSec },
      { spoofed: true, beaconRssi: -48, rssi: -71, broadcast: 380, reason: 7, channel: 6, windowSec: 10 });
    const b = new Analyzer();
    b.setOwn([AP]);
    b.beaconSeen({ bssid: AP, rssi: -48 }, 0);
    assert.equal(feed(b, 1, 30, 0, { rssi: -52 })[0].spoofed, false);
  });

  it('eine laufende Häufung: höchstens alle 60 s ein weiteres Ereignis mit den stärksten Werten, danach Ruhe', () => {
    const a = new Analyzer();
    a.setOwn([AP]);
    const all = [];
    for (let s = 0; s < 150; s++) all.push(...feed(a, s, s === 40 ? 90 : 30, 0));
    assert.equal(all.length, 3, 'Beginn, nach 60 s, nach 120 s');
    assert.equal(all[1].frames, 30 * 9 + 90, 'das stärkste Fenster');
    for (let s = 150; s < 200; s++) all.push(...feed(a, s, 0, 0));
    assert.equal(a.flooding(), false);
    assert.ok(all.length <= 4);
  });
});

// ─── Ablauf mit erfundener Funkumgebung ───────────────────────────────────
function world({ stick = true, iw = IW_MT7601U, aps = [{ bssid: AP, ssid: 'Heimnetz', ch: 6, rssi: -48 }, { bssid: GUEST, ssid: 'Gäste', ch: 6, rssi: -49 }, { bssid: NEIGH, ssid: 'Nachbar', ch: 1, rssi: -80 }], stations = [{ sta: CAM1, bssid: AP }, { sta: CAM2, bssid: AP }] } = {}) {
  let t = 1_800_000_000_000;
  const events = [];
  const w = {
    t: () => t, stickOn: stick, aps, stations, attack: null, freq: null, cap: null, calls: [], failMonitor: false, silent: false,
  };
  const sys = {
    sticks: () => (w.stickOn ? [{ phy: 'phy1', iface: 'wlan1', usbId: '148f:7601', chip: 'MT7601U', driver: 'mt7601u', external: false }] : []),
    phyInfo: async () => iw,
    parsePhy: radio.parsePhyInfo,
    parseLine: radio.parseLine,
    monitor: async (i) => { w.calls.push(['monitor', i]); if (!w.stickOn || w.failMonitor) throw new Error('No such device'); },
    tune: async (_i, f) => { if (!w.stickOn) throw new Error('No such device'); w.freq = f; },
    capture: (iface, sta) => {
      const h = { sta, alive: true, line: () => {}, exit: () => {}, onLine(fn) { h.line = fn; }, onExit(fn) { h.exit = fn; }, kill() { h.alive = false; } };
      w.cap = h;
      w.calls.push(['capture', iface, sta.length]);
      return h;
    },
  };
  const s = new Sensor({ sys, out: { event: (e) => events.push(e) }, now: () => t, bootId: 'b00t' });
  // eine Sekunde: Funk an den laufenden gc-wlanwache, dann der Takt des Dienstes
  w.second = async (ms = 1000) => {
    t += ms;
    const h = w.cap;
    if (h && h.alive) {
      if (!w.stickOn) { h.alive = false; h.exit(3); } else if (!w.silent) {
        const ch = radio.freqToChannel(w.freq);
        for (const ap of w.aps) {
          if (Math.abs(ap.ch - ch) <= 1) h.line(`B ${ap.bssid} ${w.freq} ${ap.ch} 10 ${ap.rssi - (ap.ch === ch ? 0 : 12)} ${Buffer.from(ap.ssid).toString('hex')}`);
        }
        if (w.attack && w.attack.ch === ch) h.line(`D ${w.attack.bssid} 12 ${w.attack.n} ${w.attack.bcast} ${w.attack.rssi} 7`);
        if (h.sta.length) {
          for (const st of w.stations) {
            const ap = w.aps.find((a) => a.bssid === st.bssid);
            if (ap && ap.ch === ch && h.sta.includes(st.sta)) h.line(`S ${ap.bssid} ${st.sta} ${w.freq} -55`);
          }
        }
        h.line(`T ${Math.floor(t / 1000)} 50`);
      }
    }
    await s.step();
  };
  w.run = async (sec) => { for (let i = 0; i < sec; i++) await w.second(); };
  // Suchlauf mit vielen kurzen Schritten (400 ms je Kanal)
  w.runFine = async (ms) => { const end = t + ms; while (t < end) await w.second(200); };
  return { s, w, events };
}

describe('Funk-Sensor (Ablauf)', () => {
  it('aus → keine Aufnahme; an mit gewählter BSSID → Monitor-Modus, Kanal, läuft', async () => {
    const { s, w } = world();
    await w.run(2);
    assert.equal(s.state, 'off');
    assert.equal(w.cap, null);
    s.configure({ enabled: true, bssids: [AP], channel: 6, sensitivity: 'medium' });
    await w.run(3);
    assert.equal(s.state, 'running');
    assert.deepEqual(w.calls.slice(0, 2), [['monitor', 'wlan1'], ['capture', 'wlan1', 0]]);
    assert.equal(w.freq, 2437);
    const snap = s.snapshot();
    assert.equal(snap.stick.chip, 'MT7601U');
    assert.equal(snap.stick.monitor, true);
    assert.equal(snap.channel, 6);
    assert.deepEqual(snap.own, [AP]);
    assert.equal(JSON.stringify(snap).includes('Nachbar'), false, 'fremde Netze nicht im Zustand');
  });

  it('Deauth-Flut gegen die eigene BSSID → ein Ereignis deauth mit Kanal, Signal und Fälschungs-Hinweis', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 'follow' });
    await w.run(8);
    w.attack = { bssid: AP, ch: 6, n: 41, bcast: 38, rssi: -71 };
    await w.run(5);
    const d = events.filter((e) => e.kind === 'deauth');
    assert.equal(d.length, 1);
    assert.equal(d[0].bssid, AP);
    assert.equal(d[0].channel, 6);
    assert.equal(d[0].spoofed, true);
    assert.equal(d[0].beaconRssi, -48);
    assert.match(d[0].id, /^ww-b00t-\d+$/);
    assert.equal(s.snapshot().flooding, true);
  });

  it('automatisch: Suchlauf findet die Netze der überwachten Geräte (+ gleicher AP), fremde nicht', async () => {
    const { s, w } = world();
    s.configure({ enabled: true, stations: [CAM1, CAM2], channel: 'follow' });
    await w.run(2);
    await w.runFine(30_000);
    const snap = s.snapshot();
    assert.equal(snap.scanning, false);
    assert.deepEqual(snap.own, [AP]);
    assert.deepEqual(snap.networks.map((n) => [n.bssid, n.ssid, n.devices, n.channel, n.band]), [[AP, 'Heimnetz', 2, 6, '2.4'], [GUEST, 'Gäste', 0, 6, '2.4']]);
    assert.equal(snap.channel, 6);
    assert.ok(w.calls.some((c) => c[0] === 'capture' && c[2] === 2), 'Phase 2 mit Geräteliste');
    assert.equal(w.cap.sta.length, 0, 'danach wieder ohne Datenframes');
  });

  it('„Neu suchen“ (scan-Kennung) startet einen Suchlauf, einmal je Kennung', async () => {
    const { s, w } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 'follow', stations: [CAM1] });
    await w.run(3);
    s.configure({ enabled: true, bssids: [AP], channel: 'follow', stations: [CAM1], scan: 7 });
    await w.second();
    assert.equal(s.snapshot().scanning, true);
    await w.runFine(30_000);
    assert.equal(s.snapshot().scanDone, 7);
    assert.equal(s.snapshot().networks.length, 2);
  });

  it('Kanalwechsel des Routers: Beacon auf dem Nachbarkanal → folgen, Ereignis channel', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 'follow' });
    await w.run(5);
    w.aps[0].ch = 7;
    w.aps[1].ch = 7;
    await w.run(65);
    const c = events.filter((e) => e.kind === 'channel');
    assert.deepEqual(c.map((e) => [e.from, e.to]), [[6, 7]]);
    assert.equal(s.channel, 7);
  });

  it('Kanalwechsel weit weg (1 → 11): kurzer Suchlauf über alle Kanäle', async () => {
    const { s, w, events } = world({ aps: [{ bssid: AP, ssid: 'Heimnetz', ch: 1, rssi: -48 }] });
    s.configure({ enabled: true, bssids: [AP], channel: 'follow' });
    await w.run(3);
    await w.runFine(10_000);
    assert.equal(s.channel, 1);
    w.aps[0].ch = 11;
    await w.run(61);
    await w.runFine(8_000);
    assert.equal(s.channel, 11);
    assert.deepEqual(events.filter((e) => e.kind === 'channel').map((e) => e.to).slice(-1), [11]);
    assert.equal(events.filter((e) => e.kind === 'sensor_down').length, 0);
  });

  it('fester Kanal: kein Folgen', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(3);
    w.aps[0].ch = 7;
    await w.run(70);
    assert.equal(s.channel, 6);
    assert.equal(events.filter((e) => e.kind === 'channel').length, 0);
  });

  it('Stick abgezogen → 3 Neustarts → sensor_down (unplugged); wieder eingesteckt → sensor_up', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(5);
    w.stickOn = false;
    await w.run(60);
    const down = events.filter((e) => e.kind === 'sensor_down');
    assert.equal(down.length, 1);
    assert.deepEqual({ source: down[0].source, reason: down[0].reason }, { source: 'watchdog', reason: 'unplugged' });
    assert.equal(s.state, 'down');
    assert.equal(s.snapshot().restarts, 3);
    assert.equal(s.snapshot().lastStick.chip, 'MT7601U');
    await w.run(60);
    assert.equal(events.filter((e) => e.kind === 'sensor_down').length, 1, 'nur einmal');
    w.stickOn = true;
    await w.run(90);
    const up = events.filter((e) => e.kind === 'sensor_up');
    assert.equal(up.length, 1);
    assert.equal(up[0].source, 'watchdog');
    assert.equal(s.state, 'running');
    assert.equal(s.snapshot().restarts, 0);
  });

  it('Treiber hängt (keine Sekunden-Zeilen) → Neustart; klappt er, kein sensor_down', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(5);
    w.silent = true;
    await w.run(16);
    assert.equal(s.state, 'starting');
    w.silent = false;
    await w.run(40);
    assert.equal(s.state, 'running');
    assert.equal(events.filter((e) => e.kind.startsWith('sensor')).length, 0);
  });

  it('2 min kein Beacon der eigenen BSSID (AP aus) → Neustarts → sensor_down no_beacons', async () => {
    const { s, w, events } = world({ aps: [{ bssid: AP, ssid: 'Heimnetz', ch: 6, rssi: -48 }] });
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(5);
    w.aps = [];
    await w.run(Math.ceil(NO_BEACON_MS / 1000) + 150);
    const down = events.filter((e) => e.kind === 'sensor_down');
    assert.equal(down.length, 1);
    assert.equal(down[0].reason, 'no_beacons');
  });

  it('eingeschaltet, aber kein Stick (nach 2 min) → sensor_down; Stick ohne Monitor-Modus → ungeeignet, kein Alarm', async () => {
    const a = world({ stick: false });
    a.s.configure({ enabled: true, bssids: [AP] });
    await a.w.run(30);
    assert.equal(a.s.state, 'nostick');
    await a.w.run(140);
    assert.equal(a.events.filter((e) => e.kind === 'sensor_down').length, 1);
    const b = world({ iw: IW_NO_MONITOR });
    b.s.configure({ enabled: true, bssids: [AP] });
    await b.w.run(10);
    assert.equal(b.s.state, 'unsuitable');
    assert.equal(b.s.snapshot().stick.monitor, false);
    assert.equal(b.events.length, 0);
  });

  it('„Sensor neu starten“ nach sensor_down: sofort ein neuer Versuch; ausschalten beendet den Alarm', async () => {
    const { s, w, events } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(5);
    w.stickOn = false;
    await w.run(60);
    assert.equal(s.state, 'down');
    w.stickOn = true;
    s.configure({ enabled: true, bssids: [AP], channel: 6, restart: 5 });
    await w.run(8);
    assert.equal(events.filter((e) => e.kind === 'sensor_up').length, 1, 'ohne die Minute Wartezeit');
    w.stickOn = false;
    await w.run(60);
    s.configure({ enabled: false });
    await w.run(1);
    const up = events.filter((e) => e.kind === 'sensor_up');
    assert.equal(up.length, 2);
    assert.equal(up[1].reason, 'off');
  });

  it('ausschalten beendet die Aufnahme', async () => {
    const { s, w } = world();
    s.configure({ enabled: true, bssids: [AP], channel: 6 });
    await w.run(3);
    const h = w.cap;
    s.configure({ enabled: false });
    await w.run(1);
    assert.equal(h.alive, false);
    assert.equal(s.state, 'off');
  });
});
