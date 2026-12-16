'use strict';

// „Dienste auf diesem Gateway“ (docs/setup-page.md): was die Statusseite im Heimnetz über die
// Funktionen verrät – nur eingeschaltete Dienste, Name und grober Zustand, nie Namen, Adressen
// oder Schlüssel. Dazu der Weg in den Controller (Zwischenspeicher, Link „Im Smart Home einbinden“).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectServices, stateOf } = require('../src/setup/services');
const { createSetupController } = require('../src/setup/controller');
const { envContent } = require('./helpers/fakePairServer');

const SECRETS = ['Flur', 'Wohnzimmer', '00:17:88:01:02:03:04:05', 'aa:bb:cc:dd:ee:ff', '192.168.0.33', 'KEYSECRET', 'ttyAMA0', '/dev/serial', 'Alice', 'gate.example.de/api', 'llama3', '/media/filme'];

/** FeatureManager mit Telemetrie voller sensibler Angaben – die Seite darf davon nichts zeigen. */
function fakeFm({ features = {}, radio = {}, factory = true } = {}) {
  const f = {
    netwatch: { enabled: false }, inetq: { enabled: false }, presence: { enabled: false }, ups: { enabled: false },
    dns: { enabled: false }, cache: { enabled: false }, print: { enabled: false },
    radio: { zigbee: null, stack: 'deconz', ble: false, thread: false, sticks: [] },
    ai: { enabled: false }, cameras: { enabled: false }, transcode: { enabled: false }, wlanguard: { enabled: false },
    ...features,
  };
  const loop = (extra) => ({ enabled: true, running: false, lastRunAt: 1, lastOkAt: 2, lastError: null, ...extra });
  return {
    features: f,
    radio: {
      zigbee: { phosconFactoryPassword: () => factory },
      featureTelemetry: () => ({
        enabled: true,
        stack: f.radio.stack,
        sticks: [{ id: 'uart:ttyAMA0', tty: 'ttyAMA0', model: 'RaspBee II' }],
        zigbee: { want: true, state: 'running', model: 'RaspBee II', device: 'ttyAMA0', channel: 25, devices: 3, recent: [{ mac: '00:17:88:01:02:03:04:05', name: 'Flur' }], error: null, ...(radio.zigbee || {}) },
        zigbee2mqtt: f.radio.stack === 'zigbee2mqtt' ? { want: true, state: 'running', model: 'Sonoff ZBDongle-E', device: '/dev/serial/by-id/x', channel: 15, devices: 7, ...(radio.zigbee2mqtt || {}) } : null,
        ble: { enabled: f.radio.ble, state: 'running', mode: 'passive', adapter: { name: 'hci0', model: 'KEYSECRET' }, sensors: 3, ...(radio.ble || {}) },
        thread: { want: f.radio.thread, state: 'running', network: { name: 'Wohnzimmer', panid: 1 } },
      }),
    },
    wlanguard: { telemetry: () => loop({ watched: 2, devices: [{ mac: 'aa:bb:cc:dd:ee:ff' }] }) },
    netwatch: { telemetry: () => loop({ devices: 31 }) },
    presence: { telemetry: () => loop({ tracked: 4, home: 2 }) },
    inetq: { telemetry: () => loop({ outage: null }) },
    ups: { featureTelemetry: () => loop({ host: '192.168.0.33', name: 'Alice' }) },
    dns: { featureTelemetry: () => ({ state: 'running', listen: ['192.168.0.33:53'] }) },
    cache: { featureTelemetry: () => ({ state: 'running', url: 'https://gate.example.de/api', tlsSha256: 'KEYSECRET' }) },
    print: { featureTelemetry: () => ({ state: 'running', printers: 1, scanners: 1, search: { hosts: ['192.168.0.33'] } }) },
    ai: { featureTelemetry: () => ({ enabled: true, state: 'running', models: [{ name: 'llama3' }] }) },
    cameras: { featureTelemetry: () => ({ enabled: true, state: 'running', cameras: 4 }) },
    transcode: { featureTelemetry: () => ({ enabled: true, state: 'ready', roots: ['/media/filme'] }) },
  };
}

const ALL_ON = {
  netwatch: { enabled: true }, inetq: { enabled: true }, presence: { enabled: true }, ups: { enabled: true },
  dns: { enabled: true }, cache: { enabled: true }, print: { enabled: true },
  radio: { zigbee: true, stack: 'deconz', ble: true, thread: true, sticks: [] },
  ai: { enabled: true }, cameras: { enabled: true }, transcode: { enabled: true }, wlanguard: { enabled: true },
};

describe('setup page: services on this gateway', () => {
  it('only switched-on services, in a fixed order', () => {
    const none = collectServices(fakeFm({ radio: { zigbee: { want: false, state: 'off' } } }));
    assert.deepEqual(none, []);
    const list = collectServices(fakeFm({ features: { dns: { enabled: true }, radio: { zigbee: null, stack: 'deconz', ble: true, thread: false, sticks: [] } } }));
    assert.deepEqual(list.map((x) => x.id), ['zigbee', 'ble', 'dns']);
    const all = collectServices(fakeFm({ features: ALL_ON }));
    assert.deepEqual(all.map((x) => x.id), ['zigbee', 'thread', 'ble', 'wlanguard', 'netwatch', 'presence', 'inetq', 'ups', 'dns', 'cache', 'print', 'ai', 'cameras', 'transcode']);
  });

  it('nothing sensitive: no device names, addresses, keys, paths or lists – only ids, states and small numbers', () => {
    const all = collectServices(fakeFm({ features: ALL_ON }));
    const text = JSON.stringify(all);
    for (const s of SECRETS) assert.equal(text.includes(s), false, `leaks ${s}`);
    const allowed = new Set(['id', 'stack', 'state', 'model', 'channel', 'devices', 'phoscon', 'alexa', 'sensors', 'watched', 'printers', 'scanners']);
    for (const x of all) {
      for (const [k, v] of Object.entries(x)) {
        assert.ok(allowed.has(k), `field ${k}`);
        if (k === 'phoscon') assert.deepEqual(Object.keys(v), ['factoryPassword', 'port']);
        else if (k === 'alexa') assert.equal(typeof v, 'boolean');
        else assert.ok(v === null || typeof v === 'number' || typeof v === 'string', `${x.id}.${k}`);
      }
    }
    // keine Zahl, die etwas über die Bewohner sagt
    assert.deepEqual(Object.keys(all.find((x) => x.id === 'presence')), ['id', 'state']);
    assert.deepEqual(Object.keys(all.find((x) => x.id === 'cameras')), ['id', 'state']);
  });

  it('Zigbee with deCONZ: stick, channel, devices and the Phoscon password state', () => {
    const [z] = collectServices(fakeFm());
    assert.deepEqual(z, { id: 'zigbee', stack: 'deconz', state: 'running', model: 'RaspBee II', channel: 25, devices: 3, phoscon: { factoryPassword: true, port: 8090 }, alexa: false });
    assert.equal(collectServices(fakeFm({ factory: false }))[0].phoscon.factoryPassword, false);
    assert.equal(collectServices(fakeFm({ factory: null }))[0].phoscon.factoryPassword, null);
    // läuft deCONZ nicht, ist der Zustand des Passworts egal
    const starting = collectServices(fakeFm({ radio: { zigbee: { state: 'starting' } } }))[0];
    assert.equal(starting.state, 'starting');
    assert.equal(starting.phoscon.factoryPassword, null);
  });

  it('zigbee2mqtt: the service without Phoscon', () => {
    const [z] = collectServices(fakeFm({ features: { radio: { zigbee: null, stack: 'zigbee2mqtt', ble: false, thread: false, sticks: [] } } }));
    assert.deepEqual(z, { id: 'zigbee', stack: 'zigbee2mqtt', state: 'running', model: 'Sonoff ZBDongle-E', channel: 15, devices: 7 });
  });

  it('rough states only; a broken telemetry part does not break the page', () => {
    assert.equal(stateOf('running'), 'running');
    assert.equal(stateOf('ready'), 'running');
    assert.equal(stateOf('starting'), 'starting');
    assert.equal(stateOf('service_missing'), 'problem');
    assert.equal(stateOf('rf_disconnected because of /dev/ttyAMA0'), 'problem');
    assert.equal(stateOf(undefined), 'on');
    const fm = fakeFm({ features: { ...ALL_ON } });
    fm.dns.featureTelemetry = () => { throw new Error('boom'); };
    fm.radio.featureTelemetry = () => { throw new Error('boom'); };
    const list = collectServices(fm);
    assert.equal(list.find((x) => x.id === 'dns').state, 'on');
    assert.equal(list.some((x) => x.id === 'zigbee'), false);
    // Funkmodul-Name nur, wenn er wie ein Modellname aussieht
    assert.equal(collectServices(fakeFm({ radio: { zigbee: { model: '<img src=x>' } } }))[0].model, null);
    assert.deepEqual(collectServices(null), []);
  });

  it('Internet quality during an outage, loop errors since the last success', () => {
    const fm = fakeFm({ features: { inetq: { enabled: true }, netwatch: { enabled: true }, radio: { zigbee: false, stack: 'deconz', ble: false, thread: false, sticks: [] } }, radio: { zigbee: { want: false } } });
    fm.inetq.telemetry = () => ({ enabled: true, lastOkAt: 5, outage: { start: 1, cause: 'isp' } });
    fm.netwatch.telemetry = () => ({ enabled: true, lastOkAt: 1, lastError: { at: 2, message: '192.168.0.33 unreachable' } });
    const list = collectServices(fm);
    assert.deepEqual(list, [{ id: 'netwatch', state: 'problem' }, { id: 'inetq', state: 'problem' }]);
  });
});

describe('setup page: services in the controller', () => {
  let dir; let envPath; let t;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-svc-'));
    fs.mkdirSync(path.join(dir, 'config'));
    fs.mkdirSync(path.join(dir, 'state'));
    envPath = path.join(dir, 'config', 'gateway.env');
    t = 1_000_000;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function connected(serverUrl = 'https://gate.example.de') {
    fs.writeFileSync(envPath, envContent({ serverUrl }));
    const c = createSetupController({
      envPath, stateDir: path.join(dir, 'state'), logger: { info() {}, warn() {}, error() {}, debug() {} }, now: () => t,
      checksDeps: {}, platform: { kind: 'raspberry-pi', label: 'Raspberry Pi' },
    });
    c.load();
    c.hooks.onHeartbeat({ ok: true, status: 200 });
    return c;
  }

  it('the connected page lists the services; read at most every 5 s', async () => {
    const c = connected();
    assert.deepEqual((await c.snapshot()).services, [], 'nothing attached yet');
    let reads = 0;
    const fm = fakeFm();
    c.hooks.attachServices(() => { reads += 1; return fm; });
    const snap = await c.snapshot();
    assert.deepEqual(snap.services.map((x) => x.id), ['zigbee']);
    await c.snapshot(); await c.snapshot();
    assert.equal(reads, 1);
    t += 5_000;
    await c.snapshot();
    assert.equal(reads, 2);
  });

  it('„Im Smart Home einbinden“: a link into GateControl only when GateControl offers it and deCONZ runs', async () => {
    const c = connected();
    const fm = fakeFm();
    c.hooks.attachServices(() => fm);
    // älterer Server / nicht angeboten: kein Knopf
    c.hooks.onConfig({ peer_id: 42, features: { setup_page: { status: true } } });
    assert.equal((await c.snapshot()).smarthomeUrl, null);
    c.hooks.onConfig({ peer_id: 42, features: { setup_page: { status: true, smarthome: true } } });
    t += 5_000;
    assert.equal((await c.snapshot()).smarthomeUrl, 'https://gate.example.de/gateways#gw/42/radio/smarthome');
    // ohne Kennung des Gateways
    c.hooks.onConfig({ features: { setup_page: { status: true, smarthome: true } } });
    assert.equal((await c.snapshot()).smarthomeUrl, null);
    // deCONZ läuft nicht → kein Knopf
    c.hooks.onConfig({ peer_id: 42, features: { setup_page: { status: true, smarthome: true } } });
    fm.radio.featureTelemetry = ((orig) => () => { const r = orig(); r.zigbee.state = 'starting'; return r; })(fm.radio.featureTelemetry);
    t += 5_000;
    assert.equal((await c.snapshot()).smarthomeUrl, null);
  });

  it('no link for zigbee2mqtt and none to a server without https', async () => {
    const c = connected();
    c.hooks.attachServices(() => fakeFm({ features: { radio: { zigbee: null, stack: 'zigbee2mqtt', ble: false, thread: false, sticks: [] } } }));
    c.hooks.onConfig({ peer_id: 42, features: { setup_page: { status: true, smarthome: true } } });
    assert.equal((await c.snapshot()).smarthomeUrl, null);
    const h = connected('http://192.168.0.2:3000');
    h.hooks.attachServices(() => fakeFm());
    h.hooks.onConfig({ peer_id: 42, features: { setup_page: { status: true, smarthome: true } } });
    assert.equal((await h.snapshot()).smarthomeUrl, null);
  });

  it('services only on the connected page, not while connecting', async () => {
    fs.writeFileSync(envPath, envContent({ serverUrl: 'https://gate.example.de' }));
    const c = createSetupController({
      envPath, stateDir: path.join(dir, 'state'), logger: { info() {}, warn() {}, error() {}, debug() {} }, now: () => t,
      checksDeps: {}, platform: { kind: 'linux', label: 'Linux' },
    });
    c.load();
    c.hooks.attachServices(() => fakeFm());
    const snap = await c.snapshot();
    assert.equal(snap.mode, 'connecting');
    assert.equal(snap.services, undefined);
  });
});
