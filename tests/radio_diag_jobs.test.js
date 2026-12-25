'use strict';

// Zigbee-Diagnose, Abläufe (docs/radio.md „Zigbee-Diagnose“): geführter Kanalwechsel mit Fehlern,
// Nachkontrolle und Neustart des Gateways, deCONZ neu verbinden (höchstens 3-mal in 24 h),
// WebSocket-Ereignisse und Regeln, Neustarts zählen, Sicherung pro Woche, zigbee2mqtt-Karte,
// RESTART= in zigbee.env, Management-API. deCONZ, Wächter und Zeit sind Attrappen.

process.env.TZ = 'UTC';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { ChannelJob, nextNight, JOB_FILE } = require('../src/radio/diag/channelJob');
const { RadioDiag, parseNetmap, RF_RECONNECT_MS, WIFI_MS, WIFI_JITTER_MS } = require('../src/radio/diag/diag');
const { Zigbee } = require('../src/radio/zigbee');
const { createDeconzClient } = require('../src/radio/deconz');
const { createApiServer } = require('../src/api/server');
const { createFeaturesRouter } = require('../src/api/routes/features');

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-17T12:00:00Z');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const mac = (n) => `00:15:8d:00:00:00:00:${String(n).padStart(2, '0')}`;

function clock(start = T0) {
  const c = { t: start };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.t += ms; };
  return c;
}

function fakeZigbee(over = {}) {
  return { reachable: true, key: 'KEY1ABCDEFGH', info: { channel: 15, rfconnected: true }, devices: new Map([[mac(1), {}], [mac(2), {}], [mac(3), {}]]), ...over };
}

function fakeClient(c, over = {}) {
  const st = { channel: 15, rf: true, calls: [], switchAfterMs: 40_000, setAt: null, failSet: null };
  const client = {
    st,
    async setChannel(key, ch) {
      st.calls.push(['setChannel', ch]);
      if (st.failSet) throw Object.assign(new Error('x'), { code: st.failSet });
      st.target = ch; st.setAt = c.t;
    },
    async config() {
      if (st.target && st.setAt !== null && c.t - st.setAt >= st.switchAfterMs) st.channel = st.target;
      return { zigbeechannel: st.channel, rfconnected: st.rf };
    },
    ...over,
  };
  return client;
}

describe('radio diag: guided channel change', () => {
  it('now: backup → announce → deCONZ on the new channel → follow-up; followed/missing from last seen', async () => {
    const c = clock();
    const dir = tmp('gc-ch-');
    const zigbee = fakeZigbee();
    const client = fakeClient(c);
    const seen = new Map();
    const order = [];
    const job = new ChannelJob({ zigbee, client, stateDir: dir, now: c.now, sleep: c.sleep,
      backup: async () => { order.push('backup'); return '20261217-120000-abcdef'; }, lastSeen: (m) => seen.get(m) || null });
    const r = await job.start({ channel: 25 });
    assert.equal(r.outcome, 'accepted');
    assert.equal(r.job.state, 'running');
    await job.running;
    assert.deepEqual(order, ['backup']);
    assert.deepEqual(client.st.calls, [['setChannel', 25]]);
    let s = job.status();
    assert.equal(s.state, 'checking');
    assert.equal(s.step, 'verify');
    assert.equal(s.backup, '20261217-120000-abcdef');
    assert.equal(s.from, 15);
    assert.equal(s.to, 25);
    assert.deepEqual(s.missing, [mac(1), mac(2), mac(3)]);
    assert.equal(zigbee.info.channel, 25);
    // Router melden sich, ein Batteriegerät nicht
    seen.set(mac(1), c.t + 1000); seen.set(mac(2), c.t + 2000);
    c.t += 31 * MIN;
    job.tick();
    s = job.status();
    assert.deepEqual(s.followed, [mac(1), mac(2)]);
    assert.deepEqual(s.missing, [mac(3)]);
    assert.deepEqual(s.report30.missing, [mac(3)]);
    assert.equal(s.state, 'checking');
    c.t += 24 * HOUR;
    job.tick();
    assert.equal(job.status().state, 'done');
    // der Stand liegt in /state
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, JOB_FILE), 'utf8')).state, 'done');
  });

  it('no backup → nothing changed (failed backup_failed)', async () => {
    const c = clock();
    const client = fakeClient(c);
    const job = new ChannelJob({ zigbee: fakeZigbee(), client, now: c.now, sleep: c.sleep, backup: async () => { throw new Error('watcher'); } });
    await job.start({ channel: 20 });
    await job.running;
    assert.equal(job.status().state, 'failed');
    assert.deepEqual(job.status().error, { code: 'backup_failed' });
    assert.deepEqual(client.st.calls, []);
  });

  it('deCONZ refuses the channel → announce_failed; deCONZ never reports the new channel → not_switched after 5 min', async () => {
    const c = clock();
    const client = fakeClient(c);
    client.st.failSet = 'deconz_7';
    const job = new ChannelJob({ zigbee: fakeZigbee(), client, now: c.now, sleep: c.sleep, backup: async () => 'b' });
    await job.start({ channel: 20 });
    await job.running;
    assert.deepEqual(job.status().error, { code: 'announce_failed' });
    const c2 = clock();
    const client2 = fakeClient(c2);
    client2.st.switchAfterMs = 60 * MIN;
    const job2 = new ChannelJob({ zigbee: fakeZigbee(), client: client2, now: c2.now, sleep: c2.sleep, backup: async () => 'b' });
    await job2.start({ channel: 20 });
    await job2.running;
    assert.equal(job2.status().state, 'failed');
    assert.deepEqual(job2.status().error, { code: 'not_switched' });
    assert.ok(c2.t - T0 >= 5 * MIN && c2.t - T0 < 6 * MIN);
  });

  it('radio does not come back → rf_not_back', async () => {
    const c = clock();
    const client = fakeClient(c);
    client.st.rf = false;
    const job = new ChannelJob({ zigbee: fakeZigbee(), client, now: c.now, sleep: c.sleep, backup: async () => 'b' });
    await job.start({ channel: 25 });
    await job.running;
    assert.deepEqual(job.status().error, { code: 'rf_not_back' });
  });

  it('refusals: same channel, not running, locked (firmware/busy), invalid channel, second job', async () => {
    const c = clock();
    const mk = (zigbee, locked = () => null) => new ChannelJob({ zigbee, client: fakeClient(c), now: c.now, sleep: c.sleep, backup: async () => 'b', locked });
    assert.equal((await mk(fakeZigbee()).start({ channel: 15 })).outcome, 'same');
    assert.equal((await mk(fakeZigbee({ reachable: false })).start({ channel: 25 })).outcome, 'not_running');
    assert.equal((await mk(fakeZigbee(), () => 'firmware_update').start({ channel: 25 })).outcome, 'firmware_update');
    assert.equal((await mk(fakeZigbee()).start({ channel: 14 })).outcome, 'invalid');
    assert.equal((await mk(fakeZigbee()).start({ channel: 25, at: 'later' })).outcome, 'invalid');
    const j = mk(fakeZigbee());
    assert.equal((await j.start({ channel: 25, at: 'night' })).outcome, 'accepted');
    assert.equal((await j.start({ channel: 20 })).outcome, 'busy');
  });

  it('night: planned for 03:00 local time, starts in the tick, can be cancelled before', async () => {
    assert.equal(new Date(nextNight(T0)).toISOString(), '2026-12-18T03:00:00.000Z');
    assert.equal(new Date(nextNight(Date.parse('2026-12-17T02:00:00Z'))).toISOString(), '2026-12-17T03:00:00.000Z');
    const c = clock();
    const client = fakeClient(c);
    const job = new ChannelJob({ zigbee: fakeZigbee(), client, now: c.now, sleep: c.sleep, backup: async () => 'b' });
    const r = await job.start({ channel: 25, at: 'night' });
    assert.equal(r.job.state, 'scheduled');
    assert.equal(r.job.at, '2026-12-18T03:00:00.000Z');
    job.tick();
    assert.equal(job.status().state, 'scheduled');
    c.t = Date.parse('2026-12-18T03:00:30Z');
    job.tick();
    await job.running;
    assert.equal(job.status().state, 'checking');
    assert.equal(job.cancel(), 'not_scheduled');
    const job2 = new ChannelJob({ zigbee: fakeZigbee(), client: fakeClient(c), now: c.now, sleep: c.sleep, backup: async () => 'b' });
    await job2.start({ channel: 20, at: 'night' });
    assert.equal(job2.cancel(), 'accepted');
    assert.deepEqual(job2.status().error, { code: 'cancelled' });
    // gesperrt um 03:00 (z. B. Firmware-Update läuft): nicht wechseln
    let lock = null;
    const job3 = new ChannelJob({ zigbee: fakeZigbee(), client: fakeClient(c), now: c.now, sleep: c.sleep, backup: async () => 'b', locked: () => lock });
    await job3.start({ channel: 20, at: 'night' });
    lock = 'firmware_update';
    c.t = nextNight(c.t) + 1000;
    job3.tick();
    assert.deepEqual(job3.status().error, { code: 'firmware_update' });
  });

  it('gateway restart: before the announcement → interrupted; after it → keeps waiting for the new channel; way back = same change', async () => {
    const c = clock();
    const dir = tmp('gc-ch-');
    fs.writeFileSync(path.join(dir, JOB_FILE), JSON.stringify({ id: 'aaaaaaaaaaaa', state: 'running', step: 'backup', at: new Date(T0).toISOString(), from: 15, to: 25, devices: [], followed: [], missing: [] }));
    const j1 = new ChannelJob({ zigbee: fakeZigbee(), client: fakeClient(c), stateDir: dir, now: c.now, sleep: c.sleep, backup: async () => 'b' });
    assert.equal(j1.resume(), true);
    assert.deepEqual(j1.status().error, { code: 'interrupted' });
    const client = fakeClient(c);
    client.st.target = 25; client.st.setAt = T0;
    fs.writeFileSync(path.join(dir, JOB_FILE), JSON.stringify({ id: 'bbbbbbbbbbbb', state: 'running', step: 'switch', at: new Date(T0).toISOString(), switchedAt: new Date(T0).toISOString(), from: 15, to: 25, devices: [mac(1)], followed: [], missing: [] }));
    const j2 = new ChannelJob({ zigbee: fakeZigbee(), client, stateDir: dir, now: c.now, sleep: c.sleep, backup: async () => 'b', lastSeen: () => null });
    j2.resume();
    await j2.running;
    assert.equal(j2.status().state, 'checking');
    // Rückweg während der Nachkontrolle
    const zigbee = fakeZigbee({ info: { channel: 25, rfconnected: true } });
    const back = new ChannelJob({ zigbee, client, stateDir: dir, now: c.now, sleep: c.sleep, backup: async () => 'b2' });
    const r = await back.start({ channel: 15 });
    assert.equal(r.outcome, 'accepted');
    await back.running;
    assert.equal(back.status().from, 25);
    assert.equal(back.status().to, 15);
    assert.equal(back.status().state, 'checking');
  });
});

// ─── RadioDiag ───────────────────────────────────────────────────────────

function diagWith({ c, zigbee = {}, firmware = {}, client = {}, stateDir = null, sysRoot = null, scanWifi, stack = 'deconz', z2m = null, random = () => 0.5 }) {
  const z = {
    reachable: true, key: 'KEY1ABCDEFGH', info: { channel: 15, rfconnected: true, wsPort: 8091, firmware: '0x26780700' }, devices: new Map(), raw: null,
    restarts: 0, controlAt: 0,
    want: () => true, watcher: () => ({ state: 'running', tty: 'ttyAMA0', alive: true }), service: () => 'managed',
    restart() { this.restarts++; return true; },
    ...zigbee,
  };
  const fw = { active: () => false, snapping: false, backupReason: () => null, backups: () => [], snapshotCalls: 0, async snapshot() { this.snapshotCalls++; return 'id'; }, offer: () => ({ installed: '0x26780700', latest: '0x26780700', available: false }), ...firmware };
  const d = new RadioDiag({
    zigbee: z, z2m, client: { rules: async () => ({}), ...client }, firmware: fw, touchlink: { state: 'idle' }, stack: () => stack, stateDir,
    sysRoot: sysRoot || tmp('gc-sys-'), now: c.now, sleep: c.sleep, scanWifi: scanWifi || (async () => ({ error: 'no_wifi', reason: 'no_interface' })),
    wsConnect: () => { throw new Error('no socket in tests'); }, random,
  });
  return { d, z, fw };
}

describe('radio diag: deCONZ reconnect, restarts, events', () => {
  it('radio disconnected > 2 min → deCONZ restarted, at most 3 times in 24 h, then only reported', async () => {
    const c = clock();
    const { d, z } = diagWith({ c, zigbee: { info: { channel: 15, rfconnected: false } } });
    for (let i = 0; i < 40; i++) { await d.afterPoll(); c.t += MIN; }
    assert.equal(z.restarts, 3);
    assert.deepEqual(d.restarts.map((r) => r.reason), ['rf_lost', 'auto_reconnect', 'auto_reconnect', 'auto_reconnect']);
    const e = d.evaluate();
    assert.ok(e.findings.some((f) => f.code === 'rf_disconnected' && f.severity === 'bad'));
    assert.equal(e.host.rfConnected, false);
    assert.equal(e.restarts.lastReason, 'auto_reconnect');
    // 24 h nach dem ersten Neustart geht wieder einer
    c.t = T0 + 24 * HOUR + 3 * MIN;
    await d.afterPoll();
    assert.equal(z.restarts, 4);
    d.stop();
  });

  it('short drop (< 2 min) → no restart; not during a firmware update', async () => {
    const c = clock();
    const { d, z } = diagWith({ c, zigbee: { info: { channel: 15, rfconnected: false } } });
    await d.afterPoll();
    c.t += RF_RECONNECT_MS - 1000;
    await d.afterPoll();
    z.info.rfconnected = true;
    c.t += MIN;
    await d.afterPoll();
    assert.equal(z.restarts, 0);
    const c2 = clock();
    const x = diagWith({ c: c2, zigbee: { info: { channel: 15, rfconnected: false } }, firmware: { active: () => true } });
    for (let i = 0; i < 5; i++) { await x.d.afterPoll(); c2.t += MIN; }
    assert.equal(x.z.restarts, 0);
  });

  it('restarts: watcher saw an exit, WebSocket back after a gap; own config changes do not count', () => {
    const c = clock();
    let w = { state: 'running', tty: 'ttyAMA0', alive: true };
    const { d, z } = diagWith({ c, zigbee: { watcher: () => w } });
    d.watchService();
    w = { state: 'exit', tty: '139', alive: true };
    d.watchService();
    d.watchService();
    assert.equal(d.restarts.length, 1);
    w = { state: 'running', tty: 'ttyAMA0', alive: true };
    d.watchService();
    d._wsState(true);
    c.t += 10 * MIN;
    d._wsState(false); c.t += 20_000; d._wsState(true);
    assert.equal(d.restarts.length, 2);
    z.controlAt = c.t;               // Alexa-Port umgeschaltet: deCONZ startet gewollt neu
    d._wsState(false); c.t += 20_000; d._wsState(true);
    assert.equal(d.restarts.length, 2);
    assert.equal(d.upSince, new Date(c.t).toISOString());
  });

  it('WebSocket events → timeline (trigger, light state, reachability) and rule polling after a trigger', async () => {
    const c = clock();
    let rules = { 5: { name: 'Küche Schalter', lasttriggered: 'none', timestriggered: 0, status: 'enabled' } };
    const { d } = diagWith({ c, client: { rules: async () => rules } });
    d.devs = new Map();
    d.ids = new Map([['sensors/7', mac(6)]]);
    await d._pollRules();
    d.onWsEvent({ t: 'event', e: 'changed', r: 'sensors', id: '7', state: { buttonevent: 1002, lastupdated: '2026-12-17T12:00:00.100' } });
    rules = { 5: { name: 'Küche Schalter', lasttriggered: '2026-12-17T12:00:00', timestriggered: 1, status: 'enabled' } };
    await d._pollRules();
    c.t += 300;
    d.onWsEvent({ t: 'event', e: 'changed', r: 'lights', id: '3', uniqueid: '00:15:8d:00:00:00:00:04-0b', state: { on: true, bri: 200, reachable: true } });
    d.onWsEvent({ t: 'event', e: 'changed', r: 'lights', id: '3', uniqueid: '00:15:8d:00:00:00:00:04-0b', state: { reachable: false } });
    d.onWsEvent({ t: 'event', e: 'changed', r: 'sensors', id: '9', uniqueid: '00:15:8d:00:00:00:00:07-01-0402', state: { temperature: 2100 } });
    d.onWsEvent({ t: 'event', e: 'changed', r: 'sensors', id: '9', uniqueid: '00:15:8d:00:00:00:00:07-01-0402', config: { battery: 55 } });
    const ev = d.eventsQuery({});
    assert.deepEqual(ev.map((e) => `${e.kind}:${e.ieee || e.rule}`), [`trigger:${mac(6)}`, 'rule:5', `state:${mac(4)}`, `reach:${mac(4)}`]);
    assert.deepEqual(ev[0].value, { buttonevent: 1002 });
    assert.deepEqual(ev[1].value, { name: 'Küche Schalter', count: 1 });
    assert.equal(ev[1].t, '2026-12-17T12:00:00.000Z');
    assert.deepEqual(ev[2].value, { on: true, bri: 200 });
    assert.equal(ev[3].value, false);
    assert.equal(d.tracker.batteryOf(mac(7)), 55);
    assert.deepEqual(d.eventsQuery({ ieee: [mac(4)] }).length, 2);
    if (d.rulesTimer) { clearTimeout(d.rulesTimer); d.rulesTimer = null; }
  });

  it('poll: devices from lights + sensors (router/end, battery, coordinator), state survives in /state', async () => {
    const c = clock();
    const dir = tmp('gc-diag-');
    const raw = {
      lights: {
        1: { type: 'Configuration tool', uniqueid: '00:21:2e:ff:ff:00:00:01-01', name: 'Configuration tool 1' },
        2: { type: 'Extended color light', uniqueid: `${mac(1)}-0b`, name: 'Lampe Wintergarten 1', state: { reachable: true }, lastseen: '2026-12-17T11:59Z' },
      },
      sensors: {
        3: { type: 'ZHAPresence', uniqueid: `${mac(3)}-02-0406`, name: 'Bewegungsmelder', config: { reachable: true, battery: 64 }, lastseen: '2026-12-17T11:13Z' },
        4: { type: 'ZHALightLevel', uniqueid: `${mac(3)}-02-0400`, name: 'Licht', config: { reachable: true, battery: 64 } },
        5: { type: 'Daylight', uniqueid: 'x', name: 'Daylight' },
        6: { type: 'CLIPPresence', uniqueid: `${mac(9)}-01`, name: 'clip' },
      },
    };
    const { d } = diagWith({ c, stateDir: dir, zigbee: { raw } });
    await d.afterPoll();
    const e = await d.diag({ refresh: true });
    const by = Object.fromEntries(e.devices.map((x) => [x.mac, x]));
    assert.equal(Object.keys(by).length, 3);
    assert.equal(by['00:21:2e:ff:ff:00:00:01'].kind, 'coordinator');
    assert.equal(by[mac(1)].kind, 'router');
    assert.equal(by[mac(1)].power, 'mains');
    assert.equal(by[mac(1)].lastSeen, '2026-12-17T11:59:00.000Z');
    assert.equal(by[mac(3)].kind, 'end');
    assert.equal(by[mac(3)].power, 'battery');
    assert.equal(by[mac(3)].battery, 64);
    assert.equal(by[mac(3)].lqi, null);
    assert.equal(by[mac(3)].history.length, 168);
    assert.equal(e.stack, 'deconz');
    assert.deepEqual(e.channel, { current: 15, best: null, allowed: [11, 15, 20, 25] });
    assert.equal(typeof e.score, 'number');
    assert.deepEqual(d.telemetry(), { score: e.score, findings: e.findings.length, worst: e.findings.length ? e.findings[0].severity : null, at: e.at });
    // Lampe fällt aus → Aussetzer; nach dem Neustart des Gateways noch da
    raw.lights[2].state.reachable = false;
    c.t += MIN;
    await d.afterPoll();
    d.stop();
    const { d: d2 } = diagWith({ c, stateDir: dir, zigbee: { raw: null } });
    assert.equal(d2.tracker.flaps(mac(1)), 1);
    assert.equal(fs.statSync(path.join(dir, 'radio-diag.json')).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(path.join(dir, 'radio-diag.json'), 'utf8').includes('Wintergarten'), 'no device names on disk');
  });

  it('weekly backup when the newest is older than 7 days (not while a job runs), retry after 6 h', async () => {
    const c = clock();
    const { d, fw } = diagWith({ c, firmware: { backups: () => [{ id: 'x', at: new Date(T0 - 8 * 24 * HOUR).toISOString() }] } });
    await d.afterPoll();
    assert.equal(fw.snapshotCalls, 1);
    await new Promise((r) => setImmediate(r));
    c.t += HOUR;
    await d.afterPoll();
    assert.equal(fw.snapshotCalls, 1, 'retry only after 6 h');
    c.t += 6 * HOUR;
    await d.afterPoll();
    assert.equal(fw.snapshotCalls, 2);
    const c2 = clock();
    const y = diagWith({ c: c2, firmware: { backups: () => [{ id: 'x', at: new Date(T0 - 2 * 24 * HOUR).toISOString() }] } });
    await y.d.afterPoll();
    assert.equal(y.fw.snapshotCalls, 0);
    const z = diagWith({ c: clock(), firmware: { active: () => true } });
    await z.d.afterPoll();
    assert.equal(z.fw.snapshotCalls, 0);
  });

  it('WLAN: measured every 6 h, on demand at most once a minute; channel plan uses it', async () => {
    const c = clock();
    let scans = 0;
    const scanWifi = async () => { scans++; return { at: new Date(c.t).toISOString(), iface: 'wlan0', source: 'builtin', own: null, perChannel: [{ ch: 3, count: 1, strongest: -45 }], networks: [{ ch: 3, width: 20, signal: -45 }], raw: [{ ch: 3, width: 20, signal: -45 }] }; };
    const { d } = diagWith({ c, scanWifi });
    await d.afterPoll();
    await d.wifiRunning;
    assert.equal(scans, 1);
    assert.equal(d.channelPlan().best, 25);
    c.t += HOUR;
    await d.afterPoll();
    assert.equal(scans, 1);
    const again = await d.scanWifi(true);
    assert.equal(scans, 2);
    assert.deepEqual(Object.keys(again).sort(), ['at', 'iface', 'networks', 'own', 'perChannel', 'source']);
    await d.scanWifi(true);
    assert.equal(scans, 2, 'not twice within a minute');
    c.t += 6 * HOUR;
    await d.afterPoll();
    assert.equal(scans, 3);
  });

  it('WLAN: each run ±60 min random offset (no daily pattern), the next time survives a gateway restart', async () => {
    const c = clock();
    const dir = tmp('gc-diag-');
    const times = [];
    const scanWifi = async () => { times.push(c.t); return { error: 'no_wifi', reason: 'scan_failed' }; };
    const rnd = [0, 1, 0.25, 0.75];
    let i = 0;
    const { d } = diagWith({ c, scanWifi, stateDir: dir, random: () => rnd[i++ % rnd.length] });
    for (let k = 0; k < 30 * 60; k++) { await d.afterPoll(); await d.wifiRunning; c.t += MIN; }
    const gaps = times.slice(1).map((t, k) => (t - times[k]) / MIN);
    // 6 h − 60 Min., 6 h + 60 Min., 6 h − 30 Min., 6 h + 30 Min. (auf die Abfrage jede Minute gerundet)
    assert.deepEqual(gaps.slice(0, 4), [300, 420, 330, 390]);
    assert.ok(new Set(times.map((t) => new Date(t).getUTCHours())).size > 2, 'not always at the same hours');
    for (const g of gaps) assert.ok(g >= (WIFI_MS - WIFI_JITTER_MS) / MIN && g <= (WIFI_MS + WIFI_JITTER_MS) / MIN, String(g));
    const due = d.wifiNext;
    d.stop();
    const { d: d2 } = diagWith({ c, stateDir: dir, random: () => 0 });
    assert.equal(d2.wifiNext, due);
  });

  it('own events: drop-outs that start during a Wi-Fi scan, a backup or a deCONZ restart (±2 min) are no drop-outs', async () => {
    const c = clock();
    const raw = { lights: { 2: { type: 'Extended color light', uniqueid: `${mac(1)}-0b`, name: 'Lampe', state: { reachable: true } } }, sensors: {} };
    let release;
    const scanWifi = () => new Promise((r) => { release = () => r({ error: 'no_wifi', reason: 'scan_failed' }); });
    const { d } = diagWith({ c, scanWifi, zigbee: { raw } });
    await d.afterPoll();                         // Scan beginnt
    c.t += MIN;
    raw.lights[2].state.reachable = false;        // Lampe fällt während des Scans aus
    await d.afterPoll();
    c.t += 15 * MIN;
    release();
    await d.wifiRunning;
    raw.lights[2].state.reachable = true;
    await d.afterPoll();
    let row = d.evaluate().devices.find((x) => x.mac === mac(1));
    assert.equal(row.flaps24h, 0, 'the scan does not count');
    assert.equal(row.history.slice(-1), '1');
    assert.equal(d.tracker.flaps(mac(1)), 1, 'the tracker still knows it');
    // 3 Min. nach dem Ende des Scans: zählt wieder
    c.t += 3 * MIN;
    raw.lights[2].state.reachable = false;
    await d.afterPoll();
    c.t += MIN;
    raw.lights[2].state.reachable = true;
    await d.afterPoll();
    row = d.evaluate().devices.find((x) => x.mac === mac(1));
    assert.deepEqual([row.flaps24h, row.short24h], [1, 1]);
    // deCONZ-Neustart (Wächter): ein Ausfall 1 Min. danach zählt nicht
    c.t += HOUR;
    d._restart('exit');
    c.t += MIN;
    raw.lights[2].state.reachable = false;
    await d.afterPoll();
    c.t += MIN;
    raw.lights[2].state.reachable = true;
    await d.afterPoll();
    assert.equal(d.evaluate().devices.find((x) => x.mac === mac(1)).flaps24h, 1);
    assert.equal(d.evaluate().devices[0].outages, undefined, 'outages stay on the gateway');
    // Funkmodul getrennt: Ausfälle bis zur Wiederverbindung zählen nicht
    c.t += HOUR;
    d.zigbee.info.rfconnected = false;
    await d.afterPoll();
    c.t += 30 * 1000;
    raw.lights[2].state.reachable = false;
    await d.afterPoll();
    c.t += 20 * MIN;
    d.zigbee.info.rfconnected = true;
    raw.lights[2].state.reachable = true;
    await d.afterPoll();
    assert.equal(d.evaluate().devices.find((x) => x.mac === mac(1)).flaps24h, 1);
    d.stop();
  });

  it('own events: the weekly backup', async () => {
    const c = clock();
    let done;
    const { d } = diagWith({ c, firmware: { backups: () => [], snapshot: () => new Promise((r) => { done = r; }) } });
    await d.afterPoll();
    assert.equal(d._isOwn(c.t + MIN), true, 'while it runs');
    c.t += 5 * MIN;
    done('id');
    await new Promise((r) => setImmediate(r));
    assert.equal(d.backupRunning, false);
    assert.equal(d._isOwn(c.t + MIN), true, '±2 min after the end');
    assert.equal(d._isOwn(c.t + 3 * MIN), false);
    assert.equal(d._isOwn(c.t - 8 * MIN), false, 'not before');
  });
});

describe('radio diag: zigbee2mqtt network map', () => {
  const RAW = {
    nodes: [
      { ieeeAddr: '0x00212effff000001', friendlyName: 'Coordinator', type: 'Coordinator' },
      { ieeeAddr: '0x00158d0000000001', friendlyName: 'Küchenlicht', type: 'Router' },
      { ieeeAddr: '0x00158d0000000006', friendlyName: 'Schalter', type: 'EndDevice' },
      { ieeeAddr: 'garbage', friendlyName: 'x', type: 'Router' },
    ],
    links: [
      { source: { ieeeAddr: '0x00158d0000000001' }, target: { ieeeAddr: '0x00212effff000001' }, linkquality: 196, relationship: 2, depth: 1 },
      { source: { ieeeAddr: '0x00158d0000000006' }, target: { ieeeAddr: '0x00158d0000000001' }, lqi: 74, relationship: 1, depth: 2 },
    ],
  };

  it('parses nodes and links (MACs like deCONZ, LQI 0–255)', () => {
    const m = parseNetmap(RAW);
    assert.deepEqual(m.nodes.map((n) => n.kind), ['coordinator', 'router', 'end']);
    assert.deepEqual(m.links[1], { source: mac(6), target: mac(1), lqi: 74, relationship: 1, depth: 2 });
  });

  it('on demand only, at most every 10 min; parent of an end device from the map', async () => {
    const c = clock();
    let answer = { status: 'ok', data: { type: 'raw', value: RAW } };
    const z2m = {
      running: () => true, info: { channel: 11 }, list: () => [{ ieee: mac(6), name: 'Schalter', type: 'end_device', power: 'Battery', values: { battery: 80, linkquality: 74 }, available: true, seenAt: new Date(T0).toISOString() }],
      requests: [], request(action, body) { this.requests.push([action, body]); return Promise.resolve(answer); },
    };
    const { d } = diagWith({ c, stack: 'zigbee2mqtt', z2m });
    assert.equal(diagWith({ c }).d.netmap().outcome, 'not_z2m');
    assert.equal(d.netmap().outcome, 'accepted');
    assert.deepEqual(z2m.requests[0], ['networkmap', { type: 'raw', routes: true }]);
    await d.netmapRunning;
    assert.equal(d.netmapResult().state, 'done');
    c.t += 4 * MIN;
    assert.deepEqual(d.netmap(), { outcome: 'too_soon', retryAfter: 360 });
    await d.afterPoll();
    const e = d.evaluate();
    assert.equal(e.stack, 'zigbee2mqtt');
    assert.equal(e.devices[0].parent, mac(1));
    assert.equal(e.devices[0].lqi, 74);
    assert.equal(e.devices[0].power, 'battery');
    c.t += 7 * MIN;
    answer = { status: 'error', error: 'x' };
    assert.equal(d.netmap().outcome, 'accepted');
    await d.netmapRunning;
    assert.equal(d.netmapResult().state, 'failed');
    assert.equal(d.netmapResult().nodes.length, 3, 'the last good map stays');
    assert.equal((await d.channelChange({ channel: 25 })).outcome, 'not_deconz');
  });
});

describe('radio diag: deCONZ restart via zigbee.env, client', () => {
  it('RESTART= changes zigbee.env (the watcher restarts deCONZ) and survives later writes and a gateway restart', () => {
    const ctl = tmp('gc-ctl-');
    const now = () => T0;
    fs.writeFileSync(path.join(ctl, 'deconz.state'), `running ttyACM0 ${Math.floor(T0 / 1000)}\n`);
    const stick = { tty: 'ttyACM0', dev: '166:0', deconz: true, model: 'ConBee II' };
    const z = new Zigbee({ client: {}, ctlDir: ctl, now });
    z.apply({ mode: true, sticks: [stick] });
    const file = path.join(ctl, 'zigbee.env');
    assert.equal(fs.readFileSync(file, 'utf8'), 'DEVICE=ttyACM0\nDEV=166:0\nBAUD=0\n');
    assert.equal(z.restart(), true);
    const after = fs.readFileSync(file, 'utf8');
    assert.equal(after, `DEVICE=ttyACM0\nDEV=166:0\nBAUD=0\nRESTART=${Math.floor(T0 / 1000)}\n`);
    z.apply({ mode: true, sticks: [stick] });
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    const z2 = new Zigbee({ client: {}, ctlDir: ctl, now });
    z2.apply({ mode: true, sticks: [stick] });
    assert.equal(fs.readFileSync(file, 'utf8'), after, 'a gateway restart does not restart deCONZ');
    const noWatcher = new Zigbee({ client: {}, ctlDir: path.join(ctl, 'missing'), now });
    assert.equal(noWatcher.restart(), false);
  });

  it('client: rules and setChannel (only 11/15/20/25)', async () => {
    const sent = [];
    const client = createDeconzClient({ send: async (r) => { sent.push(r); return { status: 200, json: r.method === 'GET' ? {} : [{ success: {} }] }; } });
    await client.rules('KEY1ABCDEFGH');
    await client.setChannel('KEY1ABCDEFGH', 25);
    assert.deepEqual(sent.map((r) => `${r.method} ${r.path} ${JSON.stringify(r.body || null)}`), ['GET /api/KEY1ABCDEFGH/rules null', 'PUT /api/KEY1ABCDEFGH/config {"zigbeechannel":25}']);
    await assert.rejects(client.setChannel('KEY1ABCDEFGH', 13), { code: 'bad_request' });
  });
});

// ─── Management-API ──────────────────────────────────────────────────────

const TOK = 'f'.repeat(64);
async function serverWith(radio) {
  const app = createApiServer({ bindIp: '127.0.0.1', port: 0, expectedToken: TOK, routerFactories: { '/api': () => createFeaturesRouter({ featureMgr: { radio } }) } });
  const s = app.listen(0, '127.0.0.1');
  await new Promise((r) => s.on('listening', r));
  return s;
}
function post(port, p, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Gateway-Token': TOK } }, (r) => {
      let b = '';
      r.on('data', (x) => { b += x; });
      r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null }));
    });
    req.end(data);
  });
}

describe('management API: /api/radio/zigbee/diag, events, channel, netmap', () => {
  it('validates input and maps outcomes', async () => {
    const calls = [];
    let change = { outcome: 'accepted', job: { id: 'a', state: 'running' } };
    let netmap = { outcome: 'accepted' };
    const s = await serverWith({
      diagnose: async (b) => { calls.push(['diag', b]); return { score: 58 }; },
      diagWifi: async (b) => (b.rescan ? { error: 'no_wifi', reason: 'interface_down' } : { at: 'x', perChannel: [] }),
      diagEvents: (q) => { calls.push(['events', q]); return []; },
      channelPlan: () => ({ current: 15, best: 25, allowed: [11, 15, 20, 25], scores: [] }),
      requestChannelChange: async (b) => { calls.push(['change', b]); return change; },
      channelStatus: () => null,
      requestChannelCancel: () => 'not_scheduled',
      requestNetmap: () => netmap,
      netmapResult: () => ({ state: 'idle', nodes: [], links: [] }),
    });
    const port = s.address().port;
    try {
      assert.deepEqual(await post(port, '/api/radio/zigbee/diag', { refresh: true }), { status: 200, body: { diag: { score: 58 } } });
      assert.equal((await post(port, '/api/radio/zigbee/diag/wifi', {})).status, 200);
      assert.deepEqual(await post(port, '/api/radio/zigbee/diag/wifi', { rescan: true }), { status: 409, body: { error: 'no_wifi', reason: 'interface_down' } });
      assert.equal((await post(port, '/api/radio/zigbee/events', { ieee: '0x00158d0000000001', since: '2026-12-17T12:00:00Z', limit: 50 })).status, 200);
      assert.deepEqual(calls.at(-1), ['events', { since: '2026-12-17T12:00:00Z', ieee: [mac(1)], limit: 50 }]);
      assert.equal((await post(port, '/api/radio/zigbee/events', { ieee: 'nope' })).status, 400);
      assert.equal((await post(port, '/api/radio/zigbee/events', { limit: 5000 })).status, 400);
      assert.equal((await post(port, '/api/radio/zigbee/events', { since: 'gestern' })).status, 400);
      assert.equal((await post(port, '/api/radio/zigbee/channel/plan', {})).body.best, 25);
      assert.equal((await post(port, '/api/radio/zigbee/channel/change', { channel: 13 })).status, 400);
      assert.equal((await post(port, '/api/radio/zigbee/channel/change', { channel: 25, at: 'sometime' })).status, 400);
      assert.deepEqual(await post(port, '/api/radio/zigbee/channel/change', { channel: 25, at: 'night' }), { status: 202, body: { job: { id: 'a', state: 'running' } } });
      assert.deepEqual(calls.at(-1), ['change', { channel: 25, at: 'night' }]);
      for (const o of ['busy', 'not_running', 'firmware_update', 'same', 'not_deconz']) {
        change = { outcome: o };
        assert.deepEqual(await post(port, '/api/radio/zigbee/channel/change', { channel: 25 }), { status: 409, body: { error: o } });
      }
      assert.deepEqual(await post(port, '/api/radio/zigbee/channel/status', {}), { status: 200, body: { job: null } });
      assert.equal((await post(port, '/api/radio/zigbee/channel/cancel', {})).status, 409);
      assert.equal((await post(port, '/api/radio/zigbee/netmap', {})).status, 202);
      netmap = { outcome: 'too_soon', retryAfter: 120 };
      assert.deepEqual(await post(port, '/api/radio/zigbee/netmap', {}), { status: 409, body: { error: 'too_soon', retryAfter: 120 } });
      netmap = { outcome: 'not_z2m' };
      assert.equal((await post(port, '/api/radio/zigbee/netmap', {})).body.error, 'not_z2m');
      assert.equal((await post(port, '/api/radio/zigbee/netmap/result', {})).body.netmap.state, 'idle');
    } finally { s.close(); }
  });

  it('503 without radio', async () => {
    const s = await serverWith({});
    const port = s.address().port;
    try {
      for (const p of ['diag', 'events', 'channel/plan', 'channel/status', 'netmap']) assert.equal((await post(port, `/api/radio/zigbee/${p}`, {})).status, 503, p);
    } finally { s.close(); }
  });
});
