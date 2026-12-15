'use strict';

// Touchlink (docs/radio.md „Touchlink“): suchen, blinken lassen, zurücksetzen
// und danach 60 s anlernen – über deCONZ (REST, Attrappe) und zigbee2mqtt
// (bridge/request/touchlink/…, Attrappe des Brokers), Sperre während eines
// Firmware-Updates, Management-Routen.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { Zigbee } = require('../src/radio/zigbee');
const { Zigbee2Mqtt } = require('../src/radio/z2m');
const { Touchlink, signalOf, macOfHex } = require('../src/radio/touchlink');
const { createDeconzClient } = require('../src/radio/deconz');
const { RadioService } = require('../src/radio/radio');
const { makeSysfs, CONBEE2 } = require('./helpers/fakeSysfs');
const { createApiServer } = require('../src/api/server');
const { createFeaturesRouter } = require('../src/api/routes/features');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function fakeDeconz(st) {
  return {
    st,
    probe: async () => ({}),
    createKey: async () => 'KEY1ABCDEFGH',
    config: async () => ({ zigbeechannel: 15, panid: 0x1111, fwversion: '0x26780700', devicename: 'ConBee II', rfconnected: true }),
    lights: async () => ({ 1: { type: 'Color light', name: 'Flur', modelid: 'LCT015', manufacturername: 'Philips', uniqueid: '00:17:88:01:aa:aa:aa:aa-0b', state: { reachable: true } } }),
    sensors: async () => ({}),
    permitJoin: async (k, s) => { if (st.pairFails > 0) { st.pairFails--; throw Object.assign(new Error('x'), { code: 'http_503' }); } st.permit.push(s); },
    unlock: async () => {},
    touchlinkScan: async () => { if (st.busy) throw Object.assign(new Error('503'), { code: 'http_503' }); st.scans++; st.polls = 0; },
    touchlinkResult: async () => {
      st.polls++;
      if (st.polls < 2) return { scanstate: 'scanning', result: {} };
      return { scanstate: 'idle', lastscan: '2026-12-15T10:00:00', result: st.result };
    },
    touchlinkIdentify: async (k, id) => { st.identified.push(id); },
    touchlinkReset: async (k, id) => { st.resets.push(id); },
  };
}

describe('radio touchlink: helpers', () => {
  it('signal buckets and addresses', () => {
    assert.equal(signalOf(-50), 'strong');
    assert.equal(signalOf(-70), 'medium');
    assert.equal(signalOf(-90), 'weak');
    assert.equal(signalOf(null), null);
    assert.equal(macOfHex('0x0017880102030405'), '00:17:88:01:02:03:04:05');
    assert.equal(macOfHex('0x123'), null);
  });

  it('deCONZ client: touchlink paths, ids only letters/digits', async () => {
    const seen = [];
    const c = createDeconzClient({ send: async (r) => { seen.push(`${r.method} ${r.path}`); return { status: 200, json: {} }; } });
    await c.touchlinkScan('KEY1ABCDEFGH');
    await c.touchlinkResult('KEY1ABCDEFGH');
    await c.touchlinkIdentify('KEY1ABCDEFGH', '3');
    await c.touchlinkReset('KEY1ABCDEFGH', '3');
    await c.exportConfig('KEY1ABCDEFGH');
    assert.deepEqual(seen, ['POST /api/KEY1ABCDEFGH/touchlink/scan', 'GET /api/KEY1ABCDEFGH/touchlink/scan', 'POST /api/KEY1ABCDEFGH/touchlink/3/identify',
      'POST /api/KEY1ABCDEFGH/touchlink/3/reset', 'POST /api/KEY1ABCDEFGH/config/export']);
    await assert.rejects(c.touchlinkReset('KEY1ABCDEFGH', '../config'), (e) => e.code === 'bad_request');
  });
});

describe('radio touchlink: deCONZ', () => {
  let ctl; let state; let clock; let st; let zigbee; let locked;
  beforeEach(async () => {
    ctl = tmp('gc-tl-ctl-'); state = tmp('gc-tl-st-'); clock = 1_800_000_000_000; locked = false;
    st = {
      scans: 0, polls: 0, identified: [], resets: [], permit: [], pairFails: 0,
      result: {
        1: { address: '0x90fd9fffff000021', factorynew: false, rssi: -82, channel: 11, panid: 0x2222 },
        2: { address: '0x0017880100aabb4f', factorynew: false, rssi: -48, channel: 25, panid: 0x3333 },
        3: { address: '0x00178801aaaaaaaa', factorynew: false, rssi: -55, channel: 15, panid: 0x1111 },   // schon im eigenen Netz
        4: { address: 'junk', rssi: -40, channel: 11 },
        5: { address: '0x0017880100000001', rssi: -40, channel: 9 },                                      // kein Zigbee-Kanal
      },
    };
    fs.writeFileSync(path.join(ctl, 'deconz.state'), `running ttyACM0 ${Math.floor(clock / 1000)}\n`);
    zigbee = new Zigbee({ client: fakeDeconz(st), stateDir: state, ctlDir: ctl, now: () => clock });
    zigbee.apply({ mode: true, sticks: [{ model: 'ConBee II', tty: 'ttyACM0', dev: '166:0', deconz: true, kind: 'zigbee' }], hostProfile: null });
    await zigbee.tick();
  });
  afterEach(() => { fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });
  const make = () => new Touchlink({ stack: () => 'deconz', zigbee, z2m: null, client: zigbee.client, locked: () => locked, now: () => clock, sleep: async (ms) => { clock += ms; } });

  it('scan → results sorted by signal, own lamp marked, junk dropped; identify and reset by IEEE; then pairing 60 s', async () => {
    const tl = make();
    assert.equal(await tl.identify('0x0017880100aabb4f'), 'not_found', 'nothing scanned yet');
    assert.equal(await tl.scan(), 'accepted');
    assert.equal(await tl.scan(), 'busy');
    assert.equal(tl.telemetry().state, 'scanning');
    await tl.running;
    const r = tl.result();
    assert.equal(r.state, 'idle');
    assert.deepEqual(r.results.map((x) => [x.ieee, x.signal, x.own, x.manufacturer]), [
      ['00:17:88:01:00:aa:bb:4f', 'strong', false, 'Philips'],
      ['00:17:88:01:aa:aa:aa:aa', 'strong', true, 'Philips'],
      ['90:fd:9f:ff:ff:00:00:21', 'weak', false, null],
    ]);
    assert.equal(r.results[1].model, 'LCT015', 'known from the own network');
    assert.equal(r.results[0].ref, undefined, 'internal id not shown');
    assert.deepEqual({ found: tl.telemetry().found, foreign: tl.telemetry().foreign }, { found: 3, foreign: 2 });

    assert.equal(await tl.identify('00:17:88:01:00:aa:bb:4f'), 'accepted');
    await tl.running;
    assert.deepEqual(st.identified, ['2']);
    assert.equal(tl.result().last.ok, true);

    st.pairFails = 1;
    assert.equal(await tl.reset('0x0017880100aabb4f'), 'accepted');
    await tl.running;
    assert.deepEqual(st.resets, ['2']);
    assert.deepEqual(st.permit, [60], 'pairing opened by itself (after one retry)');
    assert.ok(zigbee.telemetry().permitUntil);
    assert.deepEqual({ action: tl.result().last.action, ok: tl.result().last.ok }, { action: 'reset', ok: true });
    assert.equal(tl.result().results.some((x) => x.ieee === '00:17:88:01:00:aa:bb:4f'), false, 'reset lamp leaves the list');

    clock += 31 * 60_000;
    assert.equal(tl.result().results.length, 0, 'results expire');
  });

  it('locked during a firmware update; deCONZ busy → error busy', async () => {
    const tl = make();
    locked = true;
    assert.equal(await tl.scan(), 'firmware_update');
    locked = false;
    st.busy = true;
    assert.equal(await tl.scan(), 'accepted');
    await tl.running;
    assert.equal(tl.result().error.code, 'busy');
    zigbee.reachable = false;
    assert.equal(await tl.scan(), 'not_running');
  });
});

describe('radio touchlink: zigbee2mqtt', () => {
  it('scan / identify / factory_reset over bridge/request with a transaction, then permit_join 60', async () => {
    const pubs = [];
    let handler = null;
    const answers = {
      'touchlink/scan': () => ({ status: 'ok', data: { found: [{ ieee_address: '0x0017880100aabb4f', channel: 20 }, { ieee_address: 'nope', channel: 11 }] } }),
      'touchlink/identify': () => ({ status: 'ok', data: {} }),
      'touchlink/factory_reset': () => ({ status: 'error', error: 'Failed to factory reset device through Touchlink' }),
    };
    const mq = {
      available: () => true, brokerEnabled: () => true, localReady: () => true, setLocal() {},
      localSubscribe: (f, fn) => { handler = fn; return () => {}; },
      localPublish: async (t, p) => {
        const body = JSON.parse(p.toString());
        pubs.push([t, body]);
        const action = t.replace('zigbee2mqtt/bridge/request/', '');
        if (answers[action]) setImmediate(() => handler(`zigbee2mqtt/bridge/response/${action}`, Buffer.from(JSON.stringify({ ...answers[action](), transaction: body.transaction }))));
      },
    };
    const state = tmp('gc-tl-z2m-');
    const z = new Zigbee2Mqtt({ stateDir: state, ctlDir: state, now: Date.now });
    z.attach(mq);
    z.apply({ want: true, stick: { tty: 'ttyACM1', dev: '166:1', z2m: 'ember', model: 'Sonoff ZBDongle-E' } });
    handler('zigbee2mqtt/bridge/state', Buffer.from('{"state":"online"}'));
    const tl = new Touchlink({ stack: () => 'zigbee2mqtt', zigbee: null, z2m: z, client: null, sleep: async () => {} });
    assert.equal(await tl.scan(), 'accepted');
    await tl.running;
    assert.deepEqual(tl.result().results.map((r) => [r.ieee, r.channel, r.rssi, r.signal]), [['00:17:88:01:00:aa:bb:4f', 20, null, null]]);
    assert.equal(await tl.identify('0x0017880100aabb4f'), 'accepted');
    await tl.running;
    assert.deepEqual(pubs[1], ['zigbee2mqtt/bridge/request/touchlink/identify', { ieee_address: '0x0017880100aabb4f', channel: 20, transaction: pubs[1][1].transaction }]);
    assert.match(pubs[1][1].transaction, /^gc-[0-9a-f]{12}$/);
    assert.equal(await tl.reset('0x0017880100aabb4f'), 'accepted');
    await tl.running;
    assert.deepEqual(tl.result().last, { ...tl.result().last, action: 'reset', ok: false, error: 'reset_failed' });
    assert.equal(pubs.some(([t]) => t.endsWith('/permit_join')), false, 'no pairing after a failed reset');
    answers['touchlink/factory_reset'] = () => ({ status: 'ok', data: {} });
    assert.equal(await tl.reset('0x0017880100aabb4f'), 'accepted');
    await tl.running;
    assert.deepEqual(pubs.at(-1), ['zigbee2mqtt/bridge/request/permit_join', { time: 60 }]);
    z.stop();
    fs.rmSync(state, { recursive: true, force: true });
  });
});

describe('radio touchlink + firmware: RadioService', () => {
  it('telemetry carries touchlink and firmwareUpdate (deCONZ), zigbee2mqtt only shows the version; small heartbeat', async () => {
    const ctl = tmp('gc-rs-ctl-'); const state = tmp('gc-rs-st-');
    const st = { scans: 0, polls: 0, identified: [], resets: [], permit: [], pairFails: 0, result: {} };
    const r = new RadioService({ stateDir: state, ctlDir: ctl, client: fakeDeconz(st), sysRoot: makeSysfs({ usb: [CONBEE2] }), sleep: async () => {} });
    fs.writeFileSync(path.join(ctl, 'deconz.state'), `running ttyACM0 ${Math.floor(Date.now() / 1000)}\n`);
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), 'fw1 flasher\n');
    await r.apply({ zigbee: true });
    await r._tick();
    const t = r.featureTelemetry();
    assert.equal(t.touchlink.state, 'idle');
    assert.equal(t.zigbee.firmwareUpdate.module, 'ConBee II');
    assert.equal(t.zigbee.firmwareUpdate.installed, '0x26780700');
    assert.equal(t.zigbee.firmwareUpdate.reason, null);
    assert.ok(t.zigbee.firmwareUpdate.checkedAt, 'checked once');
    assert.ok(JSON.stringify(t).length < 4000, 'heartbeat limit 16 KB');
    assert.equal(await r.requestTouchlink('scan'), 'accepted');
    await r.touchlink.running;
    assert.deepEqual((await r.status()).touchlinkResult.results, []);
    assert.equal(await r.requestFirmwareUpdate({ version: '0x26780700' }), 'no_update');
    await r.apply({ zigbee: true, stack: 'zigbee2mqtt' });
    assert.equal(r.featureTelemetry().zigbee.firmwareUpdate.reason, 'not_deconz');
    assert.equal(await r.requestFirmwareUpdate({ version: '0x26780700' }), 'not_deconz');
    r.stop();
    fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  });
});

describe('radio touchlink + firmware: routes', () => {
  const TOK = 'f'.repeat(64);
  async function serve(radio) {
    const a = createApiServer({ bindIp: '127.0.0.1', port: 0, expectedToken: TOK, routerFactories: { '/api': () => createFeaturesRouter({ featureMgr: { radio } }) } });
    const srv = a.listen(0, '127.0.0.1');
    await new Promise((r) => srv.on('listening', r));
    return srv;
  }
  function post(srv, p, body) {
    return new Promise((resolve) => {
      const d = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d), 'X-Gateway-Token': TOK } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
          const buf = Buffer.concat(chunks);
          const json = /json/.test(r.headers['content-type'] || '');
          resolve({ status: r.statusCode, body: json ? JSON.parse(buf.toString()) : buf, headers: r.headers });
        });
      });
      req.end(d);
    });
  }

  it('touchlink, firmware status/update and backup download', async () => {
    const seen = [];
    const radio = {
      requestTouchlink: async (a, b) => { seen.push([a, b]); return a === 'identify' ? 'not_found' : (a === 'reset' ? 'firmware_update' : 'accepted'); },
      touchlinkResult: () => ({ state: 'idle', results: [] }),
      firmwareStatus: async (force) => ({ available: true, forced: force }),
      requestFirmwareUpdate: async (b) => (b.version === '0x26790700' ? 'accepted' : 'no_update'),
      firmwareBackup: (id) => (id === '20261215-101500-abcdef' ? Buffer.from([0x1f, 0x8b, 1, 2]) : null),
    };
    const a = await serve(radio);
    try {
      assert.equal((await post(a, '/api/radio/zigbee/touchlink/scan', {})).status, 202);
      assert.deepEqual((await post(a, '/api/radio/zigbee/touchlink/result', {})).body, { touchlink: { state: 'idle', results: [] } });
      assert.equal((await post(a, '/api/radio/zigbee/touchlink/identify', { ieee: 'x' })).status, 400);
      assert.deepEqual(await post(a, '/api/radio/zigbee/touchlink/identify', { ieee: '00:17:88:01:00:AA:BB:4F' }).then((r) => [r.status, r.body]), [404, { error: 'not_found' }]);
      assert.deepEqual(await post(a, '/api/radio/zigbee/touchlink/reset', { ieee: '0x0017880100aabb4f' }).then((r) => [r.status, r.body]), [409, { error: 'firmware_update' }]);
      assert.deepEqual(seen.slice(1), [['identify', { ieee: '00:17:88:01:00:aa:bb:4f' }], ['reset', { ieee: '0x0017880100aabb4f' }]]);
      assert.deepEqual((await post(a, '/api/radio/zigbee/firmware/status', { check: true })).body, { firmware: { available: true, forced: true } });
      assert.equal((await post(a, '/api/radio/zigbee/firmware/update', {})).status, 400);
      assert.equal((await post(a, '/api/radio/zigbee/firmware/update', { version: '0x26790700' })).status, 202);
      assert.deepEqual((await post(a, '/api/radio/zigbee/firmware/update', { version: '0x26800700' })).body, { error: 'no_update' });
      const dl = await post(a, '/api/radio/zigbee/backup/download', { id: '20261215-101500-abcdef' });
      assert.equal(dl.status, 200);
      assert.equal(dl.headers['content-type'], 'application/gzip');
      assert.equal(dl.headers['cache-control'], 'no-store');
      assert.deepEqual([...dl.body], [0x1f, 0x8b, 1, 2]);
      assert.equal((await post(a, '/api/radio/zigbee/backup/download', { id: '20261215-101500-000000' })).status, 404);
      assert.equal((await post(a, '/api/radio/zigbee/backup/download', { id: '../../x' })).status, 400);
    } finally { a.close(); }
    const none = await serve(undefined);
    try {
      assert.equal((await post(none, '/api/radio/zigbee/touchlink/scan', {})).status, 503);
      assert.equal((await post(none, '/api/radio/zigbee/firmware/status', {})).status, 503);
      assert.equal((await post(none, '/api/radio/zigbee/firmware/update', { version: '0x26790700' })).status, 503);
    } finally { none.close(); }
  });
});
