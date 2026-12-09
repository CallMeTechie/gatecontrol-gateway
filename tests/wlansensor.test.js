'use strict';
// WLAN-Wächter, Stufe 2 – Gateway-Seite des Funk-Sensors (src/wlanguard/sensorlink.js): Steuerdatei für
// den Dienst wlanwache, Zustand → Telemetrie und Fähigkeit, Ereignisse abholen und melden, Puffer,
// Dienst meldet nicht mehr → sensor_down (reason service), Wunsch an den Host. Adressen erfunden.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SensorLink, cleanEvent, REPORT_PATH, SERVICE_DOWN_MS } = require('../src/wlanguard/sensorlink');
const { normalizeFeatures } = require('../src/features/config');
const { FeatureManager } = require('../src/features/manager');

const AP = 'aa:bb:cc:00:00:01';
const CAM1 = 'aa:bb:cc:00:00:11';

let root;
let ctl;
let st;
let t;
let posts;
let ok;

function link(extra = {}) {
  const l = new SensorLink({
    reporter: { post: async (p, body) => { posts.push({ path: p, body: JSON.parse(JSON.stringify(body)) }); return ok ? { ok: true, status: 200 } : { ok: false, status: 503 }; } },
    stateDir: st, ctlDir: ctl, now: () => t, ...extra,
  });
  return l;
}

function writeState(s) {
  fs.writeFileSync(path.join(ctl, 'state.json'), JSON.stringify({ v: 1, at: t, ...s }));
}

function writeEvent(ev, name = ev.id) {
  fs.mkdirSync(path.join(ctl, 'events'), { recursive: true });
  fs.writeFileSync(path.join(ctl, 'events', `${t}-${name}.json`), JSON.stringify(ev));
}

const STICK = { chip: 'MT7601U', usbId: '148f:7601', driver: 'mt7601u', external: false, bands: '2.4', monitor: true, iface: 'wlan1', phy: 'phy1' };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wls-'));
  ctl = path.join(root, 'gc-wlan');
  st = path.join(root, 'state');
  fs.mkdirSync(ctl);
  fs.mkdirSync(st);
  t = 1_800_000_000_000;
  posts = [];
  ok = true;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Sensor-Verbindung im Gateway', () => {
  it('schreibt die Einstellungen für den Dienst und den Wunsch für den Host', async () => {
    const l = link();
    l.apply({ enabled: true, bssids: [AP.toUpperCase()], channel: 6, sensitivity: 'high', stations: [CAM1], scan: 3 });
    l.stop();
    const cfg = JSON.parse(fs.readFileSync(path.join(ctl, 'sensor.json'), 'utf8'));
    assert.deepEqual(cfg, { enabled: true, iface: 'auto', bssids: [AP], channel: 6, sensitivity: 'high', stations: [CAM1], scan: 3, restart: 0 });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(st, 'wlan.json'), 'utf8')), { want: true });
  });

  it('Zustand → Telemetrie (Vertrag), Fähigkeit nur mit Stick oder eingeschaltet', async () => {
    const l = link();
    l.apply(undefined);
    l.stop();
    await l.tick();
    assert.equal(l.telemetry(), null);
    assert.equal(l.capable(), false);
    writeState({ state: 'off', stick: STICK, own: [], networks: [] });
    await l.tick();
    assert.equal(l.capable(), true, 'Stick erkannt');
    assert.equal(l.telemetry().state, 'off');
    l.apply({ enabled: true, bssids: [AP] });
    l.stop();
    writeState({ state: 'running', since: t - 5000, stick: STICK, lastSeen: t, restarts: 0, channel: 6, follow: true, own: [AP], auto: false,
      networks: [{ bssid: AP, ssid: 'Heimnetz', band: '2.4', channel: 6, rssi: -48, devices: 2 }], deauthHour: 2, threshold: { frames: 20, broadcast: 5 } });
    await l.tick();
    const x = l.telemetry();
    assert.deepEqual({ state: x.state, chip: x.chip, bands: x.bands, monitor: x.monitor, driver: x.driver, driverName: x.driverName, iface: x.iface, channel: x.channel, bssids: x.bssids, deauthHour: x.deauthHour },
      { state: 'running', chip: 'MT7601U', bands: '2.4', monitor: true, driver: 'kernel', driverName: 'mt7601u', iface: 'wlan1', channel: 6, bssids: 1, deauthHour: 2 });
    assert.deepEqual(x.networks[0], { bssid: AP, ssid: 'Heimnetz', band: '2.4', channel: 6, rssi: -48, devices: 2, own: true });
    writeState({ state: 'running', stick: { ...STICK, monitor: false, driver: '88xxau', external: true } });
    await l.tick();
    assert.equal(l.telemetry().state, 'unsuitable');
    assert.equal(l.telemetry().driver, 'external');
  });

  it('holt Ereignisse ab (nur bekannte Arten und Felder), meldet sie und löscht die Dateien', async () => {
    const l = link();
    l.apply({ enabled: true, bssids: [AP] });
    l.stop();
    writeState({ state: 'running', stick: STICK });
    writeEvent({ id: 'ww-1-1', kind: 'deauth', at: t, bssid: AP, channel: 6, frames: 412, broadcast: 380, rssi: -71, beaconRssi: -48, reason: 7, spoofed: true, windowSec: 10, frame: 'deadbeef' });
    writeEvent({ id: 'ww-1-2', kind: 'channel', at: t, from: 1, to: 6 });
    writeEvent({ id: 'ww-1-3', kind: 'outage', at: t, down: [CAM1] });
    writeEvent({ id: '../böse', kind: 'deauth', at: t }, 'boese');
    await l.tick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, REPORT_PATH);
    const ev = posts[0].body.events;
    assert.deepEqual(ev.map((e) => e.kind), ['deauth', 'channel']);
    assert.equal(ev[0].frame, undefined, 'keine fremden Felder');
    assert.equal(ev[0].spoofed, true);
    assert.deepEqual(fs.readdirSync(path.join(ctl, 'events')), []);
  });

  it('Server nicht erreichbar → Puffer übersteht den Neustart, gleiche id später', async () => {
    ok = false;
    const l = link();
    l.apply({ enabled: true, bssids: [AP] });
    l.stop();
    writeState({ state: 'running', stick: STICK });
    writeEvent({ id: 'ww-1-9', kind: 'sensor_down', at: t, source: 'watchdog', reason: 'unplugged' });
    await l.tick().catch(() => {});
    assert.equal(l.queue.length, 1);
    ok = true;
    const l2 = link();
    l2.apply({ enabled: true, bssids: [AP] });
    l2.stop();
    await l2.tick();
    assert.equal(posts[posts.length - 1].body.events[0].id, 'ww-1-9');
    assert.equal(l2.queue.length, 0);
  });

  it('Dienst meldet nicht (Container weg) → nach 2 min sensor_down (service), Wunsch an den Host; zurück → sensor_up', async () => {
    const l = link({ hostProfile: { wlan_start: true } });
    l.apply({ enabled: true, bssids: [AP] });
    l.stop();
    await l.tick();
    assert.ok(fs.existsSync(path.join(st, 'wlan-start')), 'Host soll den Dienst anlegen');
    assert.equal(l.telemetry().state, 'down');
    t += SERVICE_DOWN_MS;
    await l.tick();
    const down = posts.flatMap((p) => p.body.events).filter((e) => e.kind === 'sensor_down');
    assert.deepEqual(down.map((e) => [e.source, e.reason]), [['watchdog', 'service']]);
    t += 60_000;
    await l.tick();
    assert.equal(posts.flatMap((p) => p.body.events).filter((e) => e.kind === 'sensor_down').length, 1, 'einmal');
    writeState({ state: 'running', stick: STICK });
    await l.tick();
    assert.deepEqual(posts.flatMap((p) => p.body.events).filter((e) => e.kind === 'sensor_up').map((e) => e.source), ['watchdog']);
  });

  it('ohne Volume (z. B. Synology): nichts geschrieben, keine Fähigkeit, kein Alarm solange aus', async () => {
    const l = link({ ctlDir: path.join(root, 'fehlt') });
    l.apply(undefined);
    l.stop();
    await l.tick();
    assert.equal(l.capable(), false);
    assert.equal(l.telemetry(), null);
    assert.equal(posts.length, 0);
  });

  it('cleanEvent', () => {
    assert.equal(cleanEvent({ id: 'a', kind: 'deauth', at: 1, bssid: 'x', frames: 1 }), null);
    assert.equal(cleanEvent({ id: 'a', kind: 'channel', at: 1, from: 1 }), null);
    assert.deepEqual(cleanEvent({ id: 'a', kind: 'sensor_up', at: 1, source: 'evil', reason: 'Bad Reason' }), { id: 'a', kind: 'sensor_up', at: 1, source: 'watchdog' });
  });

  it('Config-Pull: features.wlanguard.sensor auch ohne Ausfall-Wächter; FeatureManager meldet Fähigkeit und Telemetrie', () => {
    const f = normalizeFeatures({ wlanguard: { enabled: false, sensor: { enabled: true, bssids: [AP] } } });
    assert.equal(f.wlanguard.enabled, false);
    assert.equal(f.wlanguard.sensor.enabled, true);
    const applied = [];
    const stub = () => ({ apply() {}, stop() {}, telemetry: () => ({ enabled: false }), featureTelemetry: () => ({ enabled: false }) });
    const m = new FeatureManager({ netwatch: stub(), inetq: stub(), presence: stub(), ups: stub(),
      wlansensor: { apply: (c) => applied.push(c), stop() {}, telemetry: () => ({ state: 'running', chip: 'MT7601U' }), capable: () => true } });
    m.apply({ wlanguard: { enabled: false, sensor: { enabled: true, bssids: [AP] } } });
    assert.equal(applied[0].enabled, true);
    const tel = m.telemetry();
    assert.ok(tel.capabilities.includes('wlanguard-sensor'));
    assert.equal(tel.features.wlanguard.sensor.chip, 'MT7601U');
  });
});
