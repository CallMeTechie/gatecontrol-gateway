'use strict';

// Zigbee-Diagnose (docs/radio.md „Zigbee-Diagnose“): Ringpuffer der Zeitleiste, Verlauf je Gerät,
// Pi-Prüfungen (sysfs, iw), Kanalvorschlag aus dem WLAN-Scan, Note und Befunde aus den
// Beispieldaten des Entwurfs. Alles ohne echte Hardware: sysfs als Ordner, iw als Text.

process.env.TZ = 'UTC';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventRing, cleanValue, MAX_EVENTS } = require('../src/radio/diag/events');
const { DeviceTracker } = require('../src/radio/diag/tracker');
const host = require('../src/radio/diag/host');
const { planChannel, scoreChannel, overlapping } = require('../src/radio/diag/channel');
const { evaluate, daily, circularMinute } = require('../src/radio/diag/score');

const HOUR = 3600_000;
const T0 = Date.parse('2026-12-17T12:00:00Z');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const mac = (n) => `00:15:8d:00:00:00:00:${String(n).padStart(2, '0')}`;

describe('radio diag: event ring (48 h, at most 5000)', () => {
  it('keeps at most 5000 entries – the oldest go first', () => {
    let now = T0;
    const ring = new EventRing({ now: () => now });
    for (let i = 0; i < MAX_EVENTS + 3; i++) { now += 10; ring.push({ kind: 'trigger', ieee: mac(1), value: { buttonevent: i } }); }
    assert.equal(ring.size, 5000);
    const all = ring.query({ limit: 2000 });
    assert.equal(all.length, 2000);
    assert.equal(all[all.length - 1].value.buttonevent, MAX_EVENTS + 2);
    // ältester verbliebener Eintrag ist Nr. 3
    const first = ring.query({ since: T0 + 3 * 10, limit: 1 });
    assert.equal(first.length, 1);
    assert.equal(ring.items[ring.head].value.buttonevent, 3);
  });

  it('forgets entries older than 48 h', () => {
    let now = T0;
    const ring = new EventRing({ now: () => now });
    ring.push({ kind: 'reach', ieee: mac(1), value: false });
    now += 47 * HOUR;
    ring.push({ kind: 'reach', ieee: mac(1), value: true });
    assert.equal(ring.query().length, 2);
    now += 2 * HOUR;
    const left = ring.query();
    assert.equal(left.length, 1);
    assert.equal(left[0].value, true);
  });

  it('query: since (exclusive), ieee filter, limit, sorted by time; t is ISO with ms', () => {
    let now = T0;
    const ring = new EventRing({ now: () => now });
    ring.push({ kind: 'trigger', ieee: mac(1), value: { buttonevent: 1002 } });
    now += 100;
    ring.push({ kind: 'state', ieee: mac(2), value: { on: true } });
    now += 100;
    // Regel mit Zeit von deCONZ (früher als ihr Vorgänger angekommen)
    ring.push({ kind: 'rule', rule: '5', value: { name: 'Küche', count: 3 }, at: T0 + 50 });
    const all = ring.query();
    assert.deepEqual(all.map((e) => e.kind), ['trigger', 'rule', 'state']);
    assert.equal(all[0].t, new Date(T0).toISOString());
    assert.match(all[0].t, /\.\d{3}Z$/);
    assert.deepEqual(ring.query({ ieee: mac(2) }).map((e) => e.kind), ['state']);
    assert.deepEqual(ring.query({ ieee: [mac(1), mac(2)] }).length, 2);
    assert.deepEqual(ring.query({ since: new Date(T0).toISOString() }).map((e) => e.kind), ['rule', 'state']);
    assert.equal(ring.query({ limit: 1 })[0].kind, 'rule');      // neueste nach Ankunft
    assert.equal(all[1].rule, '5');
  });

  it('values: simple values, objects with at most 8 keys, text ≤ 80; unknown kinds are dropped', () => {
    assert.equal(cleanValue('x'.repeat(200)).length, 80);
    const o = cleanValue({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, 'bad key': 1, nested: { x: 1 } });
    assert.equal(Object.keys(o).length, 8);
    assert.equal(cleanValue({ nested: { x: 1 } }), undefined);
    assert.equal(cleanValue(NaN), null);
    const ring = new EventRing();
    assert.equal(ring.push({ kind: 'nope', value: 1 }), false);
    assert.equal(ring.push({ kind: 'cmd', ieee: 'not-a-mac', value: { state: 'ON' } }), true);
    assert.equal(ring.query()[0].ieee, undefined);
  });
});

describe('radio diag: device tracker', () => {
  it('counts drop-outs (reachable → not reachable), not the first report; history 168 h', () => {
    let now = T0;
    const t = new DeviceTracker({ now: () => now });
    assert.equal(t.reach(mac(1), false), null, 'first report is no flap');
    assert.equal(t.reach(mac(1), true), 'up');
    now += HOUR;
    assert.equal(t.reach(mac(1), false), 'down');
    now += HOUR;
    t.reach(mac(1), true);
    t.reach(mac(1), false);
    t.reach(mac(1), true);
    assert.equal(t.flaps(mac(1)), 2);
    now += 25 * HOUR;
    t.reach(mac(1), true);
    assert.equal(t.flaps(mac(1)), 0, 'older than 24 h');
    const h = t.history(mac(1));
    assert.equal(h.length, 168);
    assert.equal(h.slice(-1), '1');
    // eine Stunde weg (Stunden 1 und 2), die anderen Aussetzer dauerten 0 Sekunden: kurz, nicht „weg“
    assert.equal(h.slice(-28, -25), '100');
    assert.equal(h[0], '-');
    assert.equal(t.shortDrops(mac(1), 30 * HOUR), 2);
  });

  it('gone only after 10 min in a row: shorter drop-outs are counted apart, the history marks only the long ones', () => {
    let now = T0;
    const t = new DeviceTracker({ now: () => now });
    const at = (min, r) => { now = T0 + min * 60_000; t.reach(mac(1), r); };
    at(0, true);
    // 09:00 + 5 Min. weg (Abfrage alle 60 s): kurzer Aussetzer
    at(60, false); at(61, false); at(62, false); at(63, false); at(64, false); at(65, true);
    // 9:59:30 dazu genau 10 Min. am Stück: weg, die Stunden 9 und 10 sind '0'
    at(119, false); at(129, true);
    at(180, true);
    const outs = t.outages(mac(1));
    assert.deepEqual(outs.map((o) => [o.ms / 60_000, o.open]), [[5, false], [10, false]]);
    assert.equal(t.shortDrops(mac(1)), 1);
    assert.equal(t.flaps(mac(1)), 2, 'both are drop-outs');
    const h = t.history(mac(1));
    assert.equal(h.slice(-4), '1001');
    // ein laufender Ausfall zählt erst nach 10 Min. als weg
    at(190, false);
    now = T0 + 199 * 60_000;
    assert.equal(t.history(mac(1)).slice(-1), '1');
    now = T0 + 201 * 60_000;
    assert.equal(t.history(mac(1)).slice(-1), '0');
    assert.deepEqual(t.outages(mac(1)).slice(-1).map((o) => [o.ms / 60_000, o.open]), [[11, true]]);
    // eigene Ereignisse des Gateways (ignore): der Ausfall um 10:59 zählt nicht
    const ignore = (ms) => ms >= T0 + 118 * 60_000 && ms <= T0 + 121 * 60_000;
    assert.equal(t.history(mac(1), ignore).slice(-4, -1), '111');
    assert.equal(t.flaps(mac(1), 24 * HOUR, ignore), 2);
    assert.equal(t.outages(mac(1), ignore).length, 2);
    // nach einem Neustart des Gateways noch da, auch der laufende Ausfall
    const copy = new DeviceTracker({ now: () => now });
    copy.load(JSON.parse(JSON.stringify(t.toJSON())));
    assert.deepEqual(copy.outages(mac(1)), t.outages(mac(1)));
    assert.equal(copy.history(mac(1)), t.history(mac(1)));
  });

  it('state of an older version (no outages saved): outages from drop-outs and returns', () => {
    const now = T0 + 3 * HOUR;
    const t = new DeviceTracker({ now: () => now });
    t.load({ [mac(1)]: { r: false, h: [[Math.floor(T0 / HOUR), 1, 3]], d: [T0, T0 + 2 * HOUR], u: [T0 + 20 * 60_000], g: [] } });
    assert.deepEqual(t.outages(mac(1)).map((o) => [o.start, o.end, o.open]), [[T0, T0 + 20 * 60_000, false], [T0 + 2 * HOUR, now, true]]);
  });

  it('usual report interval = median of the gaps; persists across a restart', () => {
    const now = T0 + 300 * 60_000;
    const t = new DeviceTracker({ now: () => now });
    for (const m of [0, 50, 100, 150, 260]) t.seen(mac(2), T0 + m * 60_000);
    assert.equal(t.interval(mac(2)), 50 * 60);
    t.battery(mac(2), 64);
    t.reach(mac(2), true);
    const copy = new DeviceTracker({ now: () => now });
    copy.load(JSON.parse(JSON.stringify(t.toJSON())));
    assert.equal(copy.interval(mac(2)), 50 * 60);
    assert.equal(copy.batteryOf(mac(2)), 64);
    assert.equal(copy.lastSeen(mac(2)), T0 + 260 * 60_000);
    assert.equal(copy.history(mac(2)), t.history(mac(2)));
  });
});

// ─── Pi ──────────────────────────────────────────────────────────────────

function sysfs(files) {
  const root = tmp('gc-sys-');
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return root;
}

describe('radio diag: Pi checks', () => {
  it('USB 3: devices with ≥ 5000 Mbit/s, no hubs, no root hubs/interfaces; null without USB', () => {
    const root = sysfs({
      'bus/usb/devices/2-1/speed': '5000\n', 'bus/usb/devices/2-1/product': 'Elements 25A2\n', 'bus/usb/devices/2-1/bDeviceClass': '00\n',
      'bus/usb/devices/2-2/speed': '5000\n', 'bus/usb/devices/2-2/bDeviceClass': '09\n',
      'bus/usb/devices/1-1.3/speed': '12\n', 'bus/usb/devices/1-1.3/product': 'ConBee II\n',
      'bus/usb/devices/usb2/speed': '5000\n',
      'bus/usb/devices/2-1:1.0/speed': '5000\n',
    });
    assert.deepEqual(host.usb3Devices(root), [{ name: 'Elements 25A2', port: '2-1', speed: 5000 }]);
    assert.equal(host.usb3Devices(sysfs({ 'class/net/x': '' })), null);
  });

  it('under-voltage: firmware get_throttled (bit 0 now, bit 16 since boot), else hwmon, else null', () => {
    const fw = sysfs({ 'devices/platform/soc/soc:firmware/get_throttled': '50005\n' });
    assert.deepEqual(host.undervoltage(fw), { now: true, sinceBoot: true, source: 'firmware' });
    const fw2 = sysfs({ 'devices/platform/soc/soc:firmware/get_throttled': '0x10000\n' });
    assert.deepEqual(host.undervoltage(fw2), { now: false, sinceBoot: true, source: 'firmware' });
    const pi5 = sysfs({ 'devices/platform/axi/axi:firmware/get_throttled': '0\n' });
    assert.deepEqual(host.undervoltage(pi5), { now: false, sinceBoot: false, source: 'firmware' });
    const hw = sysfs({ 'class/hwmon/hwmon1/name': 'cpu_thermal\n', 'class/hwmon/hwmon2/name': 'rpi_volt\n', 'class/hwmon/hwmon2/in0_lcrit_alarm': '1\n' });
    assert.deepEqual(host.undervoltage(hw), { now: true, sinceBoot: null, source: 'hwmon' });
    assert.equal(host.undervoltage(sysfs({ 'class/hwmon/hwmon0/name': 'k10temp\n' })), null, 'not measurable');
  });

  const IW = [
    'BSS aa:bb:cc:dd:ee:01(on wlan0) -- associated',
    '\tfreq: 2422',
    '\tsignal: -45.00 dBm',
    '\tSSID: Nachbar-Netz',
    '\tDS Parameter set: channel 3',
    'BSS aa:bb:cc:dd:ee:02(on wlan0)',
    '\tfreq: 2412.0',
    '\tsignal: -71.00 dBm',
    '\tSSID: Zuhause',
    '\tHT operation:',
    '\t\t * primary channel: 1',
    '\t\t * secondary channel offset: above',
    'BSS aa:bb:cc:dd:ee:03(on wlan0)',
    '\tfreq: 5180',
    '\tsignal: -50.00 dBm',
    '\tSSID: Fuenf',
    'BSS aa:bb:cc:dd:ee:04(on wlan0)',
    '\tfreq: 2437',
    '\tsignal: -80.00 dBm',
    'BSS aa:bb:cc:dd:ee:05(on wlan0)',
    '\tfreq: 2462',
    '\tsignal: -66.00 dBm',
  ].join('\n');

  it('iw scan: only 2.4 GHz, only channel/width/signal – no names, no addresses', () => {
    const n = host.parseScan(IW);
    assert.deepEqual(n.map(({ ch, width, signal }) => ({ ch, width, signal })), [
      { ch: 3, width: 20, signal: -45 }, { ch: 11, width: 20, signal: -66 }, { ch: 1, width: 40, signal: -71 }, { ch: 6, width: 20, signal: -80 },
    ]);
    const text = JSON.stringify(n);
    assert.ok(!/Nachbar|Zuhause|aa:bb/.test(text));
    assert.deepEqual(host.perChannel(n).map((x) => x.ch), [1, 3, 6, 11]);
    assert.deepEqual(host.parseLink('Connected to 11:22:33:44:55:66 (on wlan0)\n\tSSID: x\n\tfreq: 5180\n'), { band: '5', channel: 36 });
    assert.equal(host.parseLink('Not connected.'), null);
  });

  it('scanWifi: built-in interface, never a monitor interface, never switches one on; scan dump when busy', async () => {
    const root = sysfs({
      'class/net/wlan0/wireless/x': '', 'class/net/wlan0/type': '1\n', 'class/net/wlan0/flags': '0x1003\n', 'class/net/wlan0/operstate': 'dormant\n',
      'class/net/wlan1/wireless/x': '', 'class/net/wlan1/type': '803\n', 'class/net/wlan1/flags': '0x1003\n',
      'class/net/eth0/type': '1\n',
    });
    const calls = [];
    const run = async (args) => {
      calls.push(args.join(' '));
      if (args[2] === 'scan' && args.length === 3) throw Object.assign(new Error('busy'), { busy: true });
      if (args[2] === 'link') return 'Not connected.';
      return IW;
    };
    const r = await host.scanWifi({ sysRoot: root, run, now: () => T0 });
    assert.equal(r.iface, 'wlan0');
    assert.deepEqual(calls, ['dev wlan0 scan', 'dev wlan0 scan dump', 'dev wlan0 link']);
    assert.equal(r.own, null);
    assert.equal(r.networks.length, 4);
    assert.ok(!JSON.stringify(r.networks).includes('sec'));
    const down = sysfs({ 'class/net/wlan0/wireless/x': '', 'class/net/wlan0/type': '1\n', 'class/net/wlan0/flags': '0x1002\n', 'class/net/wlan0/operstate': 'down\n' });
    assert.deepEqual(await host.scanWifi({ sysRoot: down, run }), { error: 'no_wifi', reason: 'interface_down' });
    assert.deepEqual(await host.scanWifi({ sysRoot: sysfs({ 'class/net/eth0/type': '1\n' }), run }), { error: 'no_wifi', reason: 'no_interface' });
  });
});

// ─── Kanal ───────────────────────────────────────────────────────────────

// WLAN aus dem Entwurf: 1 · −71, 3 · −45 (der eigene Router?), 6 · −80, 11 · −66
const DRAFT_WIFI = [{ ch: 1, width: 20, signal: -71 }, { ch: 3, width: 20, signal: -45 }, { ch: 6, width: 20, signal: -80 }, { ch: 11, width: 20, signal: -66 }];

describe('radio diag: channel proposal from the WLAN scan', () => {
  it('example of the draft: 15 is covered by WLAN 3, proposal 25', () => {
    const p = planChannel({ current: 15, networks: DRAFT_WIFI });
    assert.equal(p.best, 25);
    assert.deepEqual(p.allowed, [11, 15, 20, 25]);
    const by = Object.fromEntries(p.scores.map((s) => [s.ch, s]));
    assert.ok(by[15].score < 30, `15 scores ${by[15].score}`);
    assert.equal(by[15].why, 'wifi_strong');
    assert.deepEqual(by[15].wifi, [3]);
    assert.ok(by[25].score > by[20].score && by[20].score > by[11].score);
    assert.deepEqual(overlapping(15, DRAFT_WIFI), { wifi: 3, signal: -45 });
    assert.equal(overlapping(25, DRAFT_WIFI), null);
  });

  it('stays on the current channel unless another one is clearly (≥ 15 points) better', () => {
    const p = planChannel({ current: 20, networks: DRAFT_WIFI });
    assert.equal(p.best, 20);
    assert.equal(planChannel({ current: 25, networks: [] }).best, 25);
  });

  it('a 40 MHz WLAN above channel 1 also covers Zigbee 15', () => {
    assert.equal(scoreChannel(15, [{ ch: 1, width: 20, signal: -50 }]).wifi.length, 0);
    assert.deepEqual(scoreChannel(15, [{ ch: 1, width: 40, sec: 'above', signal: -50 }]).wifi, [1]);
  });

  it('without a WLAN measurement: no proposal', () => {
    const p = planChannel({ current: 15, networks: null });
    assert.equal(p.best, null);
    assert.equal(p.why, 'no_wifi_data');
  });
});

// ─── Befunde ─────────────────────────────────────────────────────────────

/** Ein Gerät über 7 Tage alle `step` ms (Standard 10 Min.) abfragen; downAt(ms) sagt, ob es gerade weg ist. */
function simulate(tracker, setNow, m, downAt, step = 600_000) {
  for (let t = T0 - 7 * 24 * HOUR + step; t <= T0; t += step) {
    setNow(t);
    tracker.reach(m, !downAt(t));
  }
}

/** Minute des Tages (UTC) zwischen a und b (b ausschließlich, über Mitternacht hinweg)? */
const between = (a, b) => (ms) => { const d = new Date(ms); const min = d.getUTCHours() * 60 + d.getUTCMinutes(); return a <= b ? min >= a && min < b : min >= a || min < b; };

/** daily() für ein Gerät, das 7 Tage lang nach downAt ausfällt (Abfrage jede Minute). */
function dailyOf(downAt, ignore = null) {
  let now = T0;
  const t = new DeviceTracker({ now: () => now });
  simulate(t, (x) => { now = x; }, mac(1), downAt, 60_000);
  now = T0;
  return daily({ history: t.history(mac(1), ignore), endHour: Math.floor(T0 / HOUR), outages: t.outages(mac(1), ignore) });
}

describe('radio diag: score and findings', () => {
  it('nightly pattern of a router: from/to from the real times, days counted', () => {
    let now = T0;
    const t = new DeviceTracker({ now: () => now });
    const night = (ms) => { const d = new Date(ms); const min = d.getUTCHours() * 60 + d.getUTCMinutes(); return min >= 22 * 60 + 30 || min < 6 * 60 + 10; };
    simulate(t, (x) => { now = x; }, mac(1), night);
    now = T0;
    const n = daily({ history: t.history(mac(1)), endHour: Math.floor(T0 / HOUR), outages: t.outages(mac(1)) });
    assert.equal(n.kind, 'nightly');
    assert.equal(n.from, '22:30');
    assert.equal(n.to, '06:10');
    assert.equal(n.days, 7);
    assert.equal(n.minutes, 460);
    // immer erreichbar oder immer weg: kein Muster
    assert.equal(daily({ history: '1'.repeat(168), endHour: 0 }), null);
    assert.equal(daily({ history: '0'.repeat(168), endHour: 0 }), null);
    assert.equal(circularMinute([23 * 60 + 50, 10]), 0);
  });

  it('daily pattern: long outages (≥ 30 min on average) → nightly; 10–29 min or short drop-outs at the same time → flaky', () => {
    const long = dailyOf(between(3 * 60, 3 * 60 + 45));
    assert.deepEqual([long.kind, long.from, long.to, long.days, long.minutes], ['nightly', '03:00', '03:45', 7, 45]);
    const mid = dailyOf(between(3 * 60, 3 * 60 + 15));
    assert.deepEqual([mid.kind, mid.from, mid.to, mid.minutes], ['flaky', '03:00', '03:15', 15]);
    // 3 Min. weg jeden Tag um 03:00: nie „weg“ (unter 10 Min.), aber ein wiederkehrender kurzer Aussetzer
    const short = dailyOf(between(3 * 60, 3 * 60 + 3));
    assert.deepEqual([short.kind, short.from, short.to, short.days, short.minutes], ['flaky', '03:00', '03:03', 7, 3]);
    // nur an 3 Tagen: kein Muster
    const few = dailyOf((ms) => between(3 * 60, 3 * 60 + 45)(ms) && ms > T0 - 3 * 24 * HOUR);
    assert.equal(few, null);
    // zu verschiedenen Zeiten: kein Muster
    assert.equal(dailyOf((ms) => { const day = Math.floor(ms / (24 * HOUR)); return between((day % 7) * 180, (day % 7) * 180 + 3)(ms); }), null);
  });

  it('own events of the gateway (here: a Wi-Fi scan at 03:00 every day) do not count', () => {
    const scan = (ms) => between(2 * 60 + 59, 3 * 60 + 2)(ms);
    assert.equal(dailyOf(between(3 * 60, 3 * 60 + 3), scan), null);
    assert.equal(dailyOf(between(3 * 60, 3 * 60 + 45), scan), null);
  });

  it('example of the draft: Wintergarten lamps gone each night, motion sensor flaps, WLAN on the Zigbee channel, USB 3 → 53 (fair)', () => {
    let now = T0;
    const t = new DeviceTracker({ now: () => now });
    const night = (ms) => { const d = new Date(ms); const min = d.getUTCHours() * 60 + d.getUTCMinutes(); return min >= 22 * 60 + 30 || min < 6 * 60 + 10; };
    const set = (x) => { now = x; };
    simulate(t, set, mac(1), night);                      // Lampe Wintergarten 1
    simulate(t, set, mac(2), night);                      // Lampe Wintergarten 2
    simulate(t, set, mac(4), () => false);                // Küchenlicht
    simulate(t, set, mac(5), () => false);                // Steckdose Kaffee
    // Bewegungsmelder: 6 Aussetzer in 24 h
    simulate(t, set, mac(3), (ms) => ms > T0 - 18 * HOUR && Math.floor(ms / 600_000) % 18 === 0);
    // Schalter Küche: 1 Aussetzer, Batterie 18 %
    simulate(t, set, mac(6), (ms) => ms > T0 - 3 * HOUR && ms < T0 - 2.5 * HOUR);
    now = T0;
    const row = (m, kind, power, extra = {}) => ({ mac: m, kind, power, lastSeen: T0 - 60_000, reachable: t.reachable(m), flaps24h: t.flaps(m), battery: null, interval: null, history: t.history(m), outages: t.outages(m), ...extra });
    const devices = [
      { mac: mac(0), kind: 'coordinator', power: 'mains' },
      row(mac(1), 'router', 'mains', { lastSeen: T0 - 6 * HOUR }), row(mac(2), 'router', 'mains', { lastSeen: T0 - 6 * HOUR }),
      row(mac(3), 'end', 'battery', { battery: 64, lastSeen: T0 - 47 * 60_000 }),
      row(mac(4), 'router', 'mains'), row(mac(5), 'router', 'mains'),
      row(mac(6), 'end', 'battery', { battery: 18, lastSeen: T0 - 2 * HOUR }),
    ];
    assert.equal(t.flaps(mac(3)), 6);
    const plan = planChannel({ current: 15, networks: DRAFT_WIFI });
    const r = evaluate({
      now: T0, devices, usb3: [{ name: 'USB-Festplatte', port: '2-1' }], undervoltage: { now: false, count: 3 },
      channel: { current: 15, best: plan.best }, networks: DRAFT_WIFI, restarts7d: 2, rf: { connected: true }, job: null,
    });
    const codes = r.findings.map((f) => `${f.code}:${f.severity}`);
    assert.deepEqual(codes.slice(0, 2).sort(), ['flaps:bad', 'router_nightly:bad']);
    assert.deepEqual(codes.slice(2).sort(), ['battery_flaps:warn', 'restarts:info', 'undervoltage:warn', 'usb3:warn', 'wifi_overlap:warn']);
    const nightlyF = r.findings.find((f) => f.code === 'router_nightly');
    assert.deepEqual(nightlyF.devices, [mac(1), mac(2)], 'one finding for both lamps');
    assert.deepEqual(nightlyF.params, { from: '22:30', to: '06:10', days: 7, minutes: 460 });
    assert.deepEqual(r.findings.find((f) => f.code === 'wifi_overlap').params, { wifi: 3, zigbee: 15, best: 25, signal: -45 });
    assert.deepEqual(r.findings.find((f) => f.code === 'battery_flaps').params, { battery: 18, count: 1 });
    assert.equal(r.score, 100 - 2 * 15 - 4 * 4 - 1);
    assert.equal(r.word, 'fair');
    assert.equal(r.worst, 'bad');
    assert.equal(r.devices.get(mac(1)).state, 'bad');
    assert.deepEqual(r.devices.get(mac(3)).reasons, ['flaps']);
    assert.equal(r.devices.has(mac(4)), false, 'healthy devices have no reasons');
    assert.ok(r.findings.every((f) => f.code !== 'device_gone'), 'a nightly router is not reported as gone every night');
    assert.ok(r.findings.every((f) => /^[A-Za-z0-9_:.-]{1,64}$/.test(f.id)));
  });

  it('short drop-outs of two routers every day at 03:00 → one milder finding (warn, −4), not „wall switch?“', () => {
    let now = T0;
    const t = new DeviceTracker({ now: () => now });
    const set = (x) => { now = x; };
    simulate(t, set, mac(1), between(3 * 60, 3 * 60 + 3), 60_000);
    simulate(t, set, mac(2), between(3 * 60 + 20, 3 * 60 + 25), 60_000);
    now = T0;
    const row = (m) => ({ mac: m, kind: 'router', power: 'mains', lastSeen: T0, reachable: true, flaps24h: t.flaps(m), battery: null, interval: null, history: t.history(m), outages: t.outages(m) });
    const r = evaluate({ now: T0, devices: [row(mac(1)), row(mac(2))] });
    assert.deepEqual(r.findings.map((f) => `${f.code}:${f.severity}`), ['router_flaky_daily:warn']);
    assert.deepEqual(r.findings[0].devices, [mac(1), mac(2)]);
    assert.deepEqual(r.findings[0].params, { from: '03:00', to: '03:03', days: 7, minutes: 3 });
    assert.equal(r.findings[0].id, `router_flaky_daily:${mac(1)}`);
    assert.equal(r.score, 96);
    assert.equal(r.devices.get(mac(1)).state, 'warn');
    assert.deepEqual(r.devices.get(mac(2)).reasons, ['router_flaky_daily']);
  });

  it('device gone: router after 1 h unreachable, battery device after twice its interval (at least 25 h)', () => {
    const base = { kind: 'router', power: 'mains', reachable: false, flaps24h: 0, history: '-'.repeat(168) };
    const r1 = evaluate({ now: T0, devices: [{ ...base, mac: mac(1), lastSeen: T0 - 30 * 60_000 }, { ...base, mac: mac(2), lastSeen: T0 - 2 * HOUR }] });
    assert.deepEqual(r1.findings.map((f) => f.id), [`device_gone:${mac(2)}`]);
    assert.deepEqual(r1.findings[0].params, { power: 'mains', hours: 2 });
    const bat = { kind: 'end', power: 'battery', reachable: true, flaps24h: 0, history: '-'.repeat(168) };
    const r2 = evaluate({ now: T0, devices: [
      { ...bat, mac: mac(3), lastSeen: T0 - 24 * HOUR },
      { ...bat, mac: mac(4), lastSeen: T0 - 26 * HOUR },
      { ...bat, mac: mac(5), lastSeen: T0 - 30 * HOUR, interval: 20 * 3600 },     // meldet sonst alle 20 h → erst nach 40 h
    ] });
    assert.deepEqual(r2.findings.map((f) => `${f.id}:${f.severity}`), [`device_gone:${mac(4)}:warn`]);
  });

  it('many flapping devices without an interference source → Pi location; empty network scores 100', () => {
    const d = (n) => ({ mac: mac(n), kind: 'end', power: 'battery', reachable: true, flaps24h: 4, lastSeen: T0, history: '-'.repeat(168) });
    const r = evaluate({ now: T0, devices: [d(1), d(2), d(3), d(4)] });
    assert.ok(r.findings.some((f) => f.code === 'pi_location'));
    const r2 = evaluate({ now: T0, devices: [d(1), d(2), d(3), d(4)], usb3: [{ name: 'x', port: '2-1' }] });
    assert.ok(!r2.findings.some((f) => f.code === 'pi_location'), 'USB 3 is the more likely cause');
    assert.equal(evaluate({ now: T0, devices: [] }).score, 100);
  });

  it('radio disconnected (bad), devices missing after a channel change (warn)', () => {
    const r = evaluate({ now: T0, devices: [], rf: { connected: false, downMinutes: 4 }, job: { state: 'checking', to: 25, missing: [mac(3)] } });
    assert.deepEqual(r.findings.map((f) => f.code), ['rf_disconnected', 'channel_missing']);
    assert.deepEqual(r.findings[1].params, { channel: 25, count: 1 });
  });
});
