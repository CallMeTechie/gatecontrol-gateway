'use strict';
// WLAN-Wächter, Stufe 1 (docs/wlanguard.md): Konfiguration, Schwellwerte (3 bzw. 6 Prüfungen),
// Lernphase mit Aussetzern, Ausfall ab minDown innerhalb von 60 s, Entwarnung nach 60 s,
// Router als Bezug, Sensor-Pi, Erkennung (Nachbartabelle → ARP-Prüfung → Ping), Puffer.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WlanGuard, REPORT_PATH, STATE_FILE } = require('../src/wlanguard/wlanguard');
const { normalizeWlanGuard } = require('../src/wlanguard/config');
const { normalizeFeatures } = require('../src/features/config');
const { FeatureManager, CAPABILITIES } = require('../src/features/manager');

const S = 15_000;
const DAY = 24 * 3600 * 1000;
const CAM1 = 'aa:bb:cc:00:00:11';
const CAM2 = 'aa:bb:cc:00:00:12';
const CAM3 = 'aa:bb:cc:00:00:13';
const PI = 'aa:bb:cc:00:00:20';

function setup({ devices = [CAM1, CAM2, CAM3], minDown = 2, tolerance = {}, learn = 0, sensorGateway = null, stateDir = null, postOk = true } = {}) {
  let t = 1_800_000_000_000;
  const posts = [];
  const env = { postOk, status: 503 };
  const g = new WlanGuard({
    scanner: { readNeighbors: async () => [], probe: async () => ({ online: new Map(), names: new Map(), responders: new Set() }) },
    pinger: { ping: async () => ({ sent: 1, received: 0, rttMs: null }) },
    reporter: { post: async (p, body) => { posts.push({ path: p, body: JSON.parse(JSON.stringify(body)) }); return env.postOk ? { ok: true, status: 200 } : { ok: false, status: env.status }; } },
    stateDir, now: () => t, bootId: 'b00t',
  });
  g.apply(normalizeWlanGuard({
    enabled: true,
    watch: { devices: devices.map((mac) => ({ mac, tolerance: tolerance[mac] || 'auto', learnUntil: learn ? t + learn : t - 1 })), minDown, intervalSec: 15, sensorGateway },
  }));
  g.loop.stop();
  const step = (seen, routerUp = true) => { t += S; return g.transitions(new Set(seen), t, routerUp); };
  return { g, posts, env, step, now: () => t, advance: (ms) => { t += ms; } };
}

describe('normalizeWlanGuard', () => {
  it('missing or garbage → off; MACs normalised and capped at 16; minDown within 1…devices', () => {
    for (const raw of [undefined, null, 'x', []]) assert.equal(normalizeWlanGuard(raw).enabled, false);
    const many = Array.from({ length: 20 }, (_, i) => ({ mac: 'AA-BB-CC-00-01-' + String(i).padStart(2, '0') }));
    const c = normalizeWlanGuard({ enabled: true, watch: { devices: [...many, { mac: 'nope' }], minDown: 99, intervalSec: 2 } });
    assert.equal(c.devices.length, 16);
    assert.equal(c.devices[0].mac, 'aa:bb:cc:00:01:00');
    assert.equal(c.devices[0].tolerance, 'auto');
    assert.equal(c.minDown, 16);
    assert.equal(c.intervalSec, 10);
    assert.equal(normalizeWlanGuard({ enabled: true, watch: { devices: [{ mac: CAM1 }], minDown: 0 } }).minDown, 1);
    assert.deepEqual(normalizeWlanGuard({ enabled: true, watch: { devices: [], sensorGateway: { mac: 'AA:BB:CC:00:00:20' } } }).sensorGateway, { mac: PI });
  });

  it('features without wlanguard (older server) → off; with it from the server → on', () => {
    assert.equal(normalizeFeatures(undefined).wlanguard.enabled, false);
    assert.equal(normalizeFeatures({}).wlanguard.enabled, false);
    const f = normalizeFeatures({ wlanguard: { enabled: true, watch: { devices: [{ mac: CAM1, tolerance: 'long', learnUntil: 5 }], minDown: 1 } } });
    assert.equal(f.wlanguard.enabled, true);
    assert.deepEqual(f.wlanguard.devices, [{ mac: CAM1, tolerance: 'long', learnUntil: 5 }]);
  });
});

describe('thresholds', () => {
  it('"weg" after 3 checks without an answer (≈ 45 s), once; back → device_up', () => {
    const { step } = setup({ devices: [CAM1, CAM2], minDown: 2 });
    assert.deepEqual(step([CAM1, CAM2]), []);
    assert.deepEqual(step([CAM2]), []);
    assert.deepEqual(step([CAM2]), []);
    const ev = step([CAM2]);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, 'device_down');
    assert.equal(ev[0].mac, CAM1);
    assert.equal(ev[0].tolerance, 'normal');
    assert.match(ev[0].id, /^b00t-\d+$/);
    assert.deepEqual(step([CAM2]), [], 'no repetition');
    assert.equal(step([CAM1, CAM2])[0].kind, 'device_up');
  });

  it('a single watched device: minDown is 1, so its loss is an outage at once', () => {
    const { step } = setup({ devices: [CAM1], minDown: 2 });
    step([CAM1]); step([]); step([]);
    assert.deepEqual(step([]).map((e) => e.kind), ['device_down', 'outage']);
  });

  it('long tolerance: 6 checks (≈ 90 s)', () => {
    const { step } = setup({ devices: [CAM1], tolerance: { [CAM1]: 'long' } });
    step([CAM1]);
    for (let i = 0; i < 5; i++) assert.deepEqual(step([]), [], 'check ' + (i + 1));
    const ev = step([]);
    assert.equal(ev[0].kind, 'device_down');
    assert.equal(ev[0].tolerance, 'long');
  });
});

describe('learning phase', () => {
  it('dropouts are counted while learning; "auto" gets the long tolerance from 2 dropouts on', () => {
    const { g, step } = setup({ devices: [CAM1], learn: 7 * DAY });
    step([CAM1]);
    step([]); step([CAM1]);           // 1st dropout
    assert.equal(g.devices.get(CAM1).dropouts, 1);
    assert.equal(g.longTolerance(g.devices.get(CAM1)), false);
    step([]); step([]); step([CAM1]); // 2nd dropout
    assert.equal(g.devices.get(CAM1).dropouts, 2);
    assert.equal(g.longTolerance(g.devices.get(CAM1)), true);
    // now 5 misses are no outage yet
    for (let i = 0; i < 5; i++) assert.deepEqual(step([]), []);
    assert.equal(step([])[0].kind, 'device_down');
    const tel = g.telemetry().devices[0];
    assert.deepEqual({ dropouts: tel.dropouts, learning: tel.learning, tolerance: tel.tolerance }, { dropouts: 2, learning: true, tolerance: 'long' });
  });

  it('after the learning phase dropouts no longer count; "normal" ignores them', () => {
    const a = setup({ devices: [CAM1], learn: 0 });
    a.step([CAM1]); a.step([]); a.step([CAM1]); a.step([]); a.step([CAM1]);
    assert.equal(a.g.devices.get(CAM1).dropouts, 0);
    const b = setup({ devices: [CAM1], learn: 7 * DAY, tolerance: { [CAM1]: 'normal' } });
    b.step([CAM1]); b.step([]); b.step([CAM1]); b.step([]); b.step([CAM1]);
    assert.equal(b.g.devices.get(CAM1).dropouts, 2);
    assert.equal(b.g.longTolerance(b.g.devices.get(CAM1)), false);
  });

  it('dropouts survive a restart (state file)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlg-'));
    try {
      const a = setup({ devices: [CAM1], learn: 7 * DAY, stateDir: dir });
      a.step([CAM1]); a.step([]); a.step([CAM1]); a.step([]); a.step([CAM1]);
      a.g._save();
      assert.ok(fs.existsSync(path.join(dir, STATE_FILE)));
      const b = setup({ devices: [CAM1], learn: 7 * DAY, stateDir: dir });
      assert.equal(b.g.devices.get(CAM1).dropouts, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('outage and all clear', () => {
  it('one device alone: no outage; ≥ minDown within 60 s: outage with the router as reference', () => {
    const { step } = setup({ devices: [CAM1, CAM2, CAM3], minDown: 2 });
    step([CAM1, CAM2, CAM3]);
    step([CAM2, CAM3]); step([CAM2, CAM3]);
    let ev = step([CAM2, CAM3]);
    assert.deepEqual(ev.map((e) => e.kind), ['device_down']);
    step([CAM3]); step([CAM3]);
    ev = step([CAM3], true);
    assert.deepEqual(ev.map((e) => e.kind), ['device_down', 'outage']);
    const o = ev[1];
    assert.deepEqual(o.down, [CAM1, CAM2]);
    assert.equal(o.routerDown, false);
    assert.ok(o.startedAt < o.at);
  });

  it('devices gone more than 60 s apart are no outage', () => {
    const { step } = setup({ devices: [CAM1, CAM2], minDown: 2 });
    step([CAM1, CAM2]);
    step([CAM2]); step([CAM2]); step([CAM2]);           // CAM1 down
    for (let i = 0; i < 4; i++) step([CAM2]);           // 60 s later …
    step([]); step([]);
    const ev = step([]);                                 // … CAM2 down
    assert.deepEqual(ev.map((e) => e.kind), ['device_down']);
  });

  it('router gone too → routerDown; changes of the list are reported; all back 60 s → clear', () => {
    const { step } = setup({ devices: [CAM1, CAM2, CAM3], minDown: 2 });
    step([CAM1, CAM2, CAM3]);
    step([CAM3], false); step([CAM3], false);
    let ev = step([CAM3], false);
    const o = ev.find((e) => e.kind === 'outage');
    assert.equal(o.routerDown, true);
    step([], false); step([], false);
    ev = step([], false);
    assert.deepEqual(ev.find((e) => e.kind === 'outage').down, [CAM1, CAM2, CAM3]);
    ev = step([CAM1, CAM2, CAM3], true);
    const upd = ev.find((e) => e.kind === 'outage');
    assert.deepEqual(upd.down, []);
    assert.equal(ev.filter((e) => e.kind === 'device_up').length, 3);
    for (let i = 0; i < 3; i++) assert.equal(step([CAM1, CAM2, CAM3]).some((e) => e.kind === 'clear'), false, 'not before 60 s');
    ev = step([CAM1, CAM2, CAM3]);
    const clear = ev.find((e) => e.kind === 'clear');
    assert.ok(clear);
    assert.equal(clear.startedAt, o.startedAt);
    assert.deepEqual(step([CAM1, CAM2, CAM3]), [], 'once');
  });

  it('a device gone again before the 60 s: no clear, the outage goes on', () => {
    const { step } = setup({ devices: [CAM1, CAM2], minDown: 2 });
    step([CAM1, CAM2]);
    step([]); step([]); step([]);
    step([CAM1, CAM2]); step([CAM1, CAM2]);
    step([CAM2]); step([CAM2]);
    const ev = step([CAM2]);
    assert.deepEqual(ev.map((e) => e.kind), ['device_down', 'outage']);
    for (let i = 0; i < 6; i++) assert.equal(step([CAM2]).some((e) => e.kind === 'clear'), false);
  });
});

describe('sensor Pi (watcher on the NAS)', () => {
  it('3 checks without an answer → sensor_down; back → sensor_up', () => {
    const { step } = setup({ devices: [CAM1], sensorGateway: { mac: PI } });
    step([CAM1, PI]);
    step([CAM1]); step([CAM1]);
    const ev = step([CAM1]);
    assert.deepEqual(ev.map((e) => [e.kind, e.source, e.mac]), [['sensor_down', 'watch', PI]]);
    assert.deepEqual(step([CAM1, PI]).map((e) => e.kind), ['sensor_up']);
  });
});

describe('detection and report', () => {
  it('REACHABLE in the neighbour table, else the ARP check of the known address, else one ping; the router too', async () => {
    let t = 1_800_000_000_000;
    const calls = { probe: [], ping: [] };
    const posts = [];
    const g = new WlanGuard({
      scanner: {
        readNeighbors: async () => [
          { ip: '192.168.1.11', mac: CAM1, state: 'REACHABLE' },
          { ip: '192.168.1.12', mac: CAM2, state: 'STALE' },
          { ip: '192.168.1.13', mac: CAM3, state: 'STALE' },
        ],
        probe: async (ips) => { calls.probe.push(ips); return { online: new Map([['192.168.1.12', CAM2]]), names: new Map(), responders: new Set() }; },
      },
      pinger: { ping: async (ip) => { calls.ping.push(ip); return { sent: 1, received: ip === '192.168.1.13' || ip === '192.168.1.1' ? 1 : 0 }; } },
      reporter: { post: async (p, b) => { posts.push({ p, b }); return { ok: true }; } },
      routerIp: () => '192.168.1.1', now: () => t,
    });
    g.apply(normalizeWlanGuard({ enabled: true, watch: { devices: [{ mac: CAM1 }, { mac: CAM2 }, { mac: CAM3 }], minDown: 2 } }));
    g.loop.stop();
    const r = await g._detect([CAM1, CAM2, CAM3]);
    assert.deepEqual([...r.seen].sort(), [CAM1, CAM2, CAM3]);
    assert.equal(r.routerUp, true);
    assert.deepEqual(calls.probe, [['192.168.1.12', '192.168.1.13']]);
    assert.deepEqual(calls.ping.sort(), ['192.168.1.1', '192.168.1.13']);
    t += S;
    await g.tick();
    const tel = g.telemetry();
    assert.equal(tel.watched, 3);
    assert.equal(tel.down, 0);
    assert.deepEqual(tel.router, { up: true });
    assert.equal(posts.length, 0, 'nothing to report');
  });

  it('events go to the server; while it is unreachable they wait (same ids), a 400 drops them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlg-'));
    try {
      const { g, posts, env, step } = setup({ devices: [CAM1, CAM2], postOk: false, stateDir: dir });
      step([CAM1, CAM2]); step([CAM2]); step([CAM2]);
      g.queue.push(...step([CAM2]));
      await assert.rejects(g._flush());
      g._save();
      assert.equal(g.queue.length, 1);
      const id = g.queue[0].id;
      const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
      assert.equal(saved.queue[0].id, id);
      env.postOk = true;
      await g._flush();
      assert.equal(g.queue.length, 0);
      assert.equal(posts.at(-1).path, REPORT_PATH);
      assert.equal(posts.at(-1).body.events[0].id, id);
      assert.deepEqual(posts.map((p) => p.body.events[0].id), [id, id]);
      env.postOk = false; env.status = 400;
      g.queue.push({ id: 'x-1', kind: 'clear', at: 1 });
      await g._flush();
      assert.equal(g.queue.length, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('switched off: no loop, nothing queued', () => {
    const { g } = setup();
    g.queue.push({ id: 'a', kind: 'clear', at: 1 });
    g.apply(normalizeWlanGuard({ enabled: false }));
    assert.equal(g.queue.length, 0);
    assert.equal(g.devices.size, 0);
    assert.equal(g.telemetry().enabled, false);
  });
});

describe('feature manager', () => {
  it('names the capability, applies features.wlanguard and reports its telemetry', () => {
    assert.ok(CAPABILITIES.includes('wlanguard'));
    const applied = [];
    const stub = () => ({ apply: (c) => applied.push(c), stop() {}, telemetry: () => ({ enabled: false }), featureTelemetry: () => ({ enabled: false }) });
    const m = new FeatureManager({ netwatch: stub(), inetq: stub(), presence: stub(), ups: stub(), wlanguard: { apply: (c) => applied.push(['wlan', c]), stop() {}, telemetry: () => ({ enabled: true, watched: 2 }) } });
    m.apply({ wlanguard: { enabled: true, watch: { devices: [{ mac: CAM1 }, { mac: CAM2 }], minDown: 2 } } });
    const w = applied.find((x) => Array.isArray(x) && x[0] === 'wlan')[1];
    assert.equal(w.enabled, true);
    assert.equal(w.devices.length, 2);
    assert.deepEqual(m.telemetry().features.wlanguard, { enabled: true, watched: 2, sensor: null });
    assert.ok(!m.telemetry().capabilities.includes('wlanguard-sensor'), 'no stick, no sensor capability');
  });
});
