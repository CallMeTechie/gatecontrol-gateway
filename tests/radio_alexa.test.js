'use strict';

// „Für Amazon Alexa freigeben“ (features.radio.alexa, Capability radio-alexa, docs/radio.md):
// deCONZ/Phoscon auf Port 80 (Hue-Bridge-Emulation), die Gateway-Seite gibt Port 80 dafür frei
// und bleibt auf Port 8642. Geprüft: zigbee.env (WEB_PORT), Reihenfolge Seite → deCONZ und zurück,
// Port des REST-Clients, Telemetrie/Capability, die Seite (zweiter Port frei, neuer Versuch).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');

const { Zigbee } = require('../src/radio/zigbee');
const { RadioService } = require('../src/radio/radio');
const { createDeconzClient } = require('../src/radio/deconz');
const { FeatureManager } = require('../src/features/manager');
const { collectServices } = require('../src/setup/services');
const { createSetupController } = require('../src/setup/controller');
const { createSetupServer } = require('../src/setup/server');
const { makeSysfs, CONBEE2 } = require('./helpers/fakeSysfs');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const ENV = 'DEVICE=ttyACM0\nDEV=166:0\nBAUD=115200\n';

function fakeDeconz() {
  return { probe: async () => ({}), createKey: async () => 'KEY1ABCDEF', config: async () => ({ zigbeechannel: 15 }), lights: async () => ({}), sensors: async () => ({}) };
}

describe('radio: Alexa – zigbee.env and the deCONZ client', () => {
  let ctl; let state;
  beforeEach(() => { ctl = tmp('gc-ctl-'); state = tmp('gc-st-'); });
  afterEach(() => { fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });

  it('WEB_PORT=80 only with web80; webPort() follows the file; a restart keeps port 80', () => {
    const sticks = [{ kind: 'zigbee', tty: 'ttyACM0', dev: '166:0', baud: 115200, deconz: true, model: 'ConBee II' }];
    const z = new Zigbee({ client: fakeDeconz(), stateDir: state, ctlDir: ctl });
    z.apply({ mode: true, sticks, hostProfile: null });
    assert.equal(read(path.join(ctl, 'zigbee.env')), ENV, 'unchanged without Alexa');
    assert.equal(z.webPort(), 8090);
    z.apply({ web80: true });
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`);
    assert.equal(z.webPort(), 80);
    assert.equal(z.telemetry().webPort, 80);
    // Gateway neu gestartet: deCONZ läuft schon auf 80 – nicht zwischendurch zurück auf 8090
    const again = new Zigbee({ client: fakeDeconz(), stateDir: state, ctlDir: ctl });
    assert.equal(again.web80, true);
    again.apply({ mode: true, sticks, hostProfile: null });
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`);
    again.apply({ web80: false });
    assert.equal(read(path.join(ctl, 'zigbee.env')), ENV);
    assert.equal(again.webPort(), 8090);
  });

  it('the REST client asks the port function on every request', async () => {
    const ports = [];
    let port = 8090;
    const c = createDeconzClient({ port: () => port, send: async (o) => { ports.push(o.port); return { status: 200, json: {} }; } });
    await c.probe();
    port = 80;
    await c.probe();
    assert.deepEqual(ports, [8090, 80]);
  });
});

describe('radio: Alexa – RadioService', () => {
  let ctl; let state; let sys; let r; const clock = 1_800_000_000_000;
  beforeEach(() => {
    ctl = tmp('gc-ctl-'); state = tmp('gc-st-');
    sys = makeSysfs({ usb: [CONBEE2] });
  });
  afterEach(() => { if (r) r.stop(); r = null; fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });
  const watcher = (caps = 'fw1\nweb80\n') => {
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), caps);
    fs.writeFileSync(path.join(ctl, 'deconz.state'), `running ttyACM0 ${Math.floor(clock / 1000)}\n`);
  };
  const make = () => new RadioService({ stateDir: state, ctlDir: ctl, sysRoot: sys, client: fakeDeconz(), now: () => clock,
    ble: { apply() {}, stop() {}, telemetry: () => ({}), list: () => [] } });

  it('on: first the page frees port 80, then deCONZ moves to 80; off: deCONZ back to 8090, the page takes port 80 back', async () => {
    watcher();
    r = make();
    const calls = [];
    let release;
    r.attachPort80((on) => { calls.push(on); return new Promise((res) => { release = res; }); });
    await r.apply({ zigbee: true });
    assert.equal(read(path.join(ctl, 'zigbee.env')), ENV);
    assert.deepEqual(calls, [], 'nothing to hand over while Alexa is off');
    assert.deepEqual(r.featureTelemetry().zigbee.alexa, { enabled: false, available: true, reason: null, state: 'off' });

    await r.apply({ zigbee: true, alexa: true });
    await flush();
    assert.deepEqual(calls, [true]);
    assert.equal(read(path.join(ctl, 'zigbee.env')), ENV, 'deCONZ waits until port 80 is free');
    assert.equal(r.featureTelemetry().zigbee.alexa.state, 'switching');
    release();
    await flush();
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`);
    await r._tick();
    const t = r.featureTelemetry().zigbee;
    assert.equal(t.webPort, 80);
    assert.deepEqual(t.alexa, { enabled: true, available: true, reason: null, state: 'active' });

    await r.apply({ zigbee: true, alexa: false });
    assert.equal(read(path.join(ctl, 'zigbee.env')), ENV, 'deCONZ back on 8090 at once');
    await flush();
    assert.deepEqual(calls, [true, false]);
    assert.equal(r.featureTelemetry().zigbee.webPort, 8090);
  });

  it('only with deCONZ: zigbee2mqtt → reason stack; old watcher → service_outdated; zigbee off → zigbee_off', async () => {
    watcher('fw1\nflasher\n');
    r = make();
    const calls = [];
    r.attachPort80((on) => { calls.push(on); });
    await r.apply({ zigbee: true, alexa: true });
    assert.deepEqual(r.featureTelemetry().zigbee.alexa, { enabled: true, available: false, reason: 'service_outdated', state: 'unavailable' });
    watcher();
    r.refresh();
    await flush();
    assert.deepEqual(calls, [true]);
    await r.apply({ zigbee: true, alexa: true, stack: 'zigbee2mqtt' });
    await flush();
    assert.equal(r.featureTelemetry().zigbee.alexa.reason, 'stack');
    assert.deepEqual(calls, [true, false], 'port 80 back to the page');
    await r.apply({ zigbee: false, alexa: true });
    assert.equal(r.featureTelemetry().zigbee.alexa.reason, 'zigbee_off');
  });

  it('gateway restart: deCONZ already on port 80 stays there – before and after the first config', async () => {
    watcher();
    fs.writeFileSync(path.join(ctl, 'zigbee.env'), `${ENV}WEB_PORT=80\n`);
    r = make();
    const calls = [];
    r.attachPort80((on) => { calls.push(on); return new Promise(() => {}); });   // die Seite antwortet nie
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`, 'no decision before features.radio');
    await r.apply({ zigbee: true, alexa: true });
    await flush();
    assert.deepEqual(calls, [true]);
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`, 'never back to 8090 in between');
  });

  it('without the gateway page (GC_SETUP_PAGE=off) deCONZ moves at once', async () => {
    watcher();
    r = make();
    await r.apply({ zigbee: true, alexa: true });
    assert.equal(read(path.join(ctl, 'zigbee.env')), `${ENV}WEB_PORT=80\n`);
  });

  it('capability radio-alexa only on the Pi image or with a watcher that can do port 80', async () => {
    r = make();
    const fm = new FeatureManager({ netwatch: { telemetry: () => null }, inetq: { telemetry: () => null }, presence: { telemetry: () => null }, ups: { telemetry: () => null, featureTelemetry: () => null }, radio: r });
    const caps = () => fm.telemetry().capabilities;
    r.refresh();
    assert.equal(caps().includes('radio-alexa'), false, 'Docker/LXC: no switch');
    fs.writeFileSync(path.join(state, 'hardware.json'), JSON.stringify({ radio_start: true }));
    r.refresh();
    assert.equal(caps().includes('radio-alexa'), true, 'Pi image');
    fs.rmSync(path.join(state, 'hardware.json'));
    r.refresh();
    watcher();
    assert.equal(caps().includes('radio-alexa'), true, 'watcher with web80');
  });

  it('page services: Phoscon port and the Alexa hint', () => {
    const fm = (zigbee) => ({ features: { radio: { stack: 'deconz' } }, radio: { featureTelemetry: () => ({ zigbee }), zigbee: { phosconFactoryPassword: () => false } } });
    const on = collectServices(fm({ want: true, state: 'running', webPort: 80, alexa: { enabled: true, state: 'active' } }))[0];
    assert.deepEqual({ port: on.phoscon.port, alexa: on.alexa }, { port: 80, alexa: true });
    const off = collectServices(fm({ want: true, state: 'running', webPort: 8090, alexa: { enabled: false } }))[0];
    assert.deepEqual({ port: off.phoscon.port, alexa: off.alexa }, { port: 8090, alexa: false });
    const old = collectServices(fm({ want: true, state: 'running' }))[0];
    assert.equal(old.phoscon.port, 8090, 'older telemetry without webPort');
  });
});

describe('setup page: second port handed to deCONZ (Alexa)', () => {
  let dir; let server; let blocker;
  beforeEach(() => {
    dir = tmp('gc-setup80-');
    fs.mkdirSync(path.join(dir, 'config'));
    fs.mkdirSync(path.join(dir, 'state'));
  });
  afterEach(async () => {
    if (server) await server.stop();
    server = null;
    if (blocker) await new Promise((r) => blocker.close(r));
    blocker = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 20)); }
  };

  it('closes only the second port, keeps the main port; takes it back and retries while it is still busy', async () => {
    const controller = createSetupController({ envPath: path.join(dir, 'config', 'gateway.env'), stateDir: path.join(dir, 'state'), logger: silent,
      checksDeps: { internetAndClock: async () => ({ internet: true, clock: true }), vpnDevice: async () => ({ ok: true }), configWritable: () => true },
      platform: { kind: 'other', label: 'Test' } });
    controller.load();
    const [main, alt] = [await freePort(), await freePort()];
    server = createSetupServer({ controller, logger: silent, port: main, altPort: alt, bind: '127.0.0.1', retryMs: 30 });
    await server.start();
    assert.ok(server.address(main) && server.address(alt), 'both ports open');

    await controller.hooks.releaseAltPort(true);
    assert.equal(server.address(alt), null, 'second port free for deCONZ');
    assert.ok(server.address(main), 'page stays on the main port');
    assert.equal(controller.altReleased(), true);
    assert.equal((await controller.snapshot()).mode, 'setup');

    // deCONZ hält Port 80 noch kurz: die Seite versucht es weiter
    blocker = net.createServer().listen(alt, '127.0.0.1');
    await new Promise((r) => blocker.on('listening', r));
    await controller.hooks.releaseAltPort(false);
    assert.equal(server.address(alt), null, 'still busy');
    await new Promise((r) => blocker.close(r));
    blocker = null;
    await until(() => server.address(alt));
    assert.ok(server.address(main));
  });
});
