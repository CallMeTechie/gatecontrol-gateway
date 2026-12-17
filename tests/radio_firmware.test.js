'use strict';

// Firmware des deCONZ-Funkmoduls (docs/radio.md „Firmware des Funkmoduls“):
// geprüfte Liste, Angebot, Auftrag mit Sicherung → Download/SHA-256 → Wächter
// (GCFFlasher) → Prüfung, Fehlerfälle, Fortsetzen nach Neustart, Sicherungen.
// deCONZ, Wächter, Download und Host sind Attrappen; die Zeit läuft über sleep().

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const { Zigbee } = require('../src/radio/zigbee');
const { FirmwareUpdater, validEntries, latestFor, moduleOf, parseFlashLog, platformOf, JOB_FILE } = require('../src/radio/firmware');
const SHIPPED = require('../src/radio/zigbee-firmware.json');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const FW = crypto.randomBytes(4096);
const FW_SHA = crypto.createHash('sha256').update(FW).digest('hex');
const entry = (module, version, over = {}) => {
  const tag = module.replace(/ /g, '');
  const file = `deCONZ_${tag}_${version}.bin.GCF`;
  return { module, version, file, url: `https://deconz.dresden-elektronik.de/deconz-firmware/${file}`, size: FW.length, sha256: FW_SHA, ...over };
};
const LIST = { firmware: [entry('ConBee II', '0x26790700'), entry('ConBee II', '0x26720700'), entry('RaspBee II', '0x26790700'), entry('ConBee III', '0x26560900')] };

describe('radio firmware: list and module', () => {
  it('the shipped list is valid: three modules, only HTTPS at dresden elektronik, SHA-256 and size', () => {
    const e = validEntries(SHIPPED);
    assert.equal(e.length, SHIPPED.firmware.length);
    assert.deepEqual(e.map((x) => x.module).sort(), ['ConBee II', 'ConBee III', 'RaspBee II']);
    for (const x of e) {
      assert.ok(x.url.startsWith('https://deconz.dresden-elektronik.de/deconz-firmware/'));
      assert.match(x.sha256, /^[0-9a-f]{64}$/);
    }
  });

  it('validEntries drops anything doubtful', () => {
    const bad = [
      entry('ConBee II', '0x26790700', { url: 'http://deconz.dresden-elektronik.de/deconz-firmware/deCONZ_ConBeeII_0x26790700.bin.GCF' }),
      entry('ConBee II', '0x26790700', { url: 'https://example.invalid/deCONZ_ConBeeII_0x26790700.bin.GCF' }),
      entry('ConBee II', '0x26790900'),                     // Plattform 09 ist nicht ConBee II
      entry('ConBee II', '0x26790700', { sha256: 'abc' }),
      entry('ConBee II', '0x26790700', { size: 5 * 1024 * 1024 }),
      entry('ConBee', '0x26790500'),                        // Modul nicht dabei
      entry('ConBee II', '0x26790700', { file: '../x.GCF' }),
    ];
    assert.deepEqual(validEntries({ firmware: bad }), []);
    assert.equal(latestFor('ConBee II', validEntries(LIST)).version, '0x26790700');
    assert.equal(latestFor('ConBee I', validEntries(LIST)), null);
  });

  it('moduleOf: name, device and platform byte must agree', () => {
    assert.equal(moduleOf({ stickModel: 'RaspBee II', tty: 'ttyAMA0', firmware: '0x26780700' }), 'RaspBee II');
    assert.equal(moduleOf({ stickModel: 'ConBee II', devicename: 'ConBee II', tty: 'ttyACM0', firmware: '0x26780700' }), 'ConBee II');
    assert.equal(moduleOf({ stickModel: 'ConBee III', tty: 'ttyUSB0', firmware: '0x26550900' }), 'ConBee III');
    assert.equal(moduleOf({ stickModel: 'RaspBee II', tty: 'ttyACM0' }), null, 'RaspBee only on the UART');
    assert.equal(moduleOf({ stickModel: 'ConBee III', tty: 'ttyUSB0', firmware: '0x26780700' }), null, 'platform byte differs');
    assert.equal(moduleOf({ stickModel: 'ConBee II', devicename: 'RaspBee II', tty: 'ttyACM0' }), null, 'deCONZ says otherwise');
    assert.equal(moduleOf({ stickModel: 'Sonoff ZBDongle-E', tty: 'ttyUSB0' }), null);
    assert.equal(platformOf('0x26780700'), 0x07);
  });

  it('parseFlashLog: progress and success line of GCFFlasher', () => {
    assert.deepEqual(parseFlashLog('\r  5% uploading ###\r 62% uploading ####'), { progress: 62, ok: false });
    assert.deepEqual(parseFlashLog(' 100% uploading\n\x1b[32mfirmware successful written\n\x1b[0m'), { progress: 100, ok: true });
  });
});

// ─── Auftrag ─────────────────────────────────────────────────────────────

function fakeDeconz(st) {
  const down = () => Object.assign(new Error('down'), { code: 'unreachable' });
  return {
    st,
    probe: async () => { if (!st.up) throw down(); return {}; },
    createKey: async () => 'KEY1ABCDEFGH',
    config: async () => ({ zigbeechannel: st.channel, panid: st.panid, fwversion: st.fw, devicename: st.devicename, rfconnected: true }),
    lights: async () => {
      if (!st.up) throw down();
      const out = {};
      for (let i = 0; i < st.lights; i++) out[i + 1] = { type: 'Color light', uniqueid: `00:17:88:01:00:00:00:${String(i).padStart(2, '0')}-0b`, state: { reachable: i < st.reachable } };
      return out;
    },
    sensors: async () => ({}),
    permitJoin: async () => {},
    unlock: async () => {},
    exportConfig: async () => { if (st.exportFails) throw Object.assign(new Error('503'), { code: 'http_503' }); st.exports++; return [{ success: {} }]; },
  };
}

describe('radio firmware: update job', () => {
  let ctl; let state; let clock; let st; let w; let zigbee;
  beforeEach(() => {
    ctl = tmp('gc-fw-ctl-'); state = tmp('gc-fw-st-');
    clock = 1_800_000_000_000;
    st = { up: true, fw: '0x26780700', channel: 15, panid: 0x1a2b, devicename: 'ConBee II', lights: 3, reachable: 3, exports: 0 };
    // Attrappe des Wächters im Dienst deconz: Aufträge aus fwjob.env, Zustand in fwjob.state
    w = { last: null, phase: null, flashOk: [true], attempts: 0, comesBack: true, files: [], caps: 'fw1 flasher' };
  });
  afterEach(() => { fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });

  const say = () => fs.writeFileSync(path.join(ctl, 'deconz.state'), `${w.phase === 'flashing' ? 'flash' : 'running'} ttyACM0 ${Math.floor(clock / 1000)}\n`);
  const jobState = (req, phase, code = '0') => fs.writeFileSync(path.join(ctl, 'fwjob.state'), `${req} ${phase} ${code} ${Math.floor(clock / 1000)}\n`);
  function watcherStep() {
    say();
    const env = fs.existsSync(path.join(ctl, 'fwjob.env')) ? fs.readFileSync(path.join(ctl, 'fwjob.env'), 'utf8') : '';
    const req = (/^JOB=([0-9a-f]{12})$/m.exec(env) || [])[1];
    if (!req) return;
    const action = (/^ACTION=(\w+)$/m.exec(env) || [])[1];
    if (req !== w.last) {
      w.last = req;
      if (action === 'backup') {
        fs.writeFileSync(path.join(ctl, 'backup.tar.gz'), zlib.gzipSync('deCONZ.conf'));
        jobState(req, 'backup_ok');
        return;
      }
      const file = (/^FILE=(fw-[0-9a-f]{12}\.gcf)$/m.exec(env) || [])[1];
      const sha = (/^SHA256=([0-9a-f]{64})$/m.exec(env) || [])[1];
      const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(ctl, file))).digest('hex');
      w.files.push(file);
      if (got !== sha) { jobState(req, 'invalid', 'sha'); return; }
      st.up = false;                                  // deCONZ angehalten
      w.phase = 'flashing';
      fs.writeFileSync(path.join(ctl, 'fwjob.log'), 'RaspBee reset failed\r 40% uploading ###');
      jobState(req, 'flashing');
      return;
    }
    if (w.phase === 'flashing') {
      const ok = w.flashOk[w.attempts] === true;
      w.attempts++;
      w.phase = null;
      fs.writeFileSync(path.join(ctl, 'fwjob.log'), ok ? ' 100% uploading\nfirmware successful written\n' : 'query bootloader failed\n');
      if (ok) st.fw = w.target;
      st.up = w.comesBack;                            // der Wächter startet deCONZ wieder
      jobState(req, 'flash_done');
    }
  }
  const sleep = async (ms) => { clock += ms; watcherStep(); };
  const downloadOk = async (url, dest) => { fs.writeFileSync(dest, FW); return { status: 200, bytes: FW.length, sha256: FW_SHA }; };

  async function setup({ model = 'ConBee II', tty = 'ttyACM0', download = downloadOk, hostProfile = null } = {}) {
    if (model === 'RaspBee II') { st.devicename = 'RaspBee II'; }
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), w.caps + '\n');
    say();
    zigbee = new Zigbee({ client: fakeDeconz(st), stateDir: state, ctlDir: ctl, now: () => clock });
    zigbee.apply({ mode: true, sticks: [{ model, tty, dev: tty === 'ttyAMA0' ? '204:64' : '166:0', deconz: true, baud: 115200, kind: 'zigbee' }], hostProfile: null });
    await zigbee.tick();
    const fw = new FirmwareUpdater({ zigbee, client: zigbee.client, stateDir: state, ctlDir: ctl, now: () => clock, sleep, download, list: LIST, hostProfile: () => hostProfile });
    return fw;
  }

  it('offer: update available, can update; without the new watcher: service_outdated', async () => {
    const fw = await setup();
    const t = fw.telemetry();
    assert.deepEqual({ module: t.module, installed: t.installed, latest: t.latest, available: t.available, canUpdate: t.canUpdate, reason: t.reason },
      { module: 'ConBee II', installed: '0x26780700', latest: '0x26790700', available: true, canUpdate: true, reason: null });
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), 'fw1\n');
    assert.equal(fw.reason(), 'no_flasher');
    fs.rmSync(path.join(ctl, 'deconz.caps'));
    assert.equal(fw.reason(), 'service_outdated');
    assert.equal(await fw.start({ version: '0x26790700' }), 'service_outdated');
    st.fw = '0x26790700';
    await zigbee.tick();
    assert.equal(fw.telemetry().available, false, 'up to date');
  });

  it('happy path: backup (0600, kept) → download checked → watcher writes → same channel and network, devices back', async () => {
    const fw = await setup();
    w.target = '0x26790700';
    assert.equal(await fw.start({ version: '0x26720700' }), 'no_update', 'only the offered version');
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.start({ version: '0x26790700' }), 'busy');
    assert.equal(zigbee.state(), 'updating');
    assert.equal(await zigbee.pair(60), 'firmware_update', 'no pairing during the update');
    assert.equal(await fw.running, 'done');
    const t = fw.telemetry();
    assert.equal(t.job.state, 'done');
    assert.equal(t.job.error, null);
    assert.deepEqual({ ...t.job.result, durationS: undefined }, { version: '0x26790700', channel: 15, sameChannel: true, sameNetwork: true, devicesBack: 3, devicesTotal: 3, durationS: undefined });
    assert.equal(t.installed, '0x26790700');
    assert.equal(st.exports, 1);
    const backups = fw.backups();
    assert.equal(backups.length, 1);
    assert.equal(t.job.backup, backups[0].id);
    const file = path.join(state, 'radio-backups', `deconz-${backups[0].id}.tar.gz`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(fw.backupFile(backups[0].id).length > 10);
    assert.equal(fw.backupFile('../../etc/passwd'), null);
    assert.equal(zigbee.updating, false);
    assert.equal(zigbee.state(), 'running');
    assert.equal(fs.existsSync(path.join(ctl, 'fwjob.env')), false, 'job files cleaned up');
    assert.equal(fs.readdirSync(ctl).filter((n) => n.endsWith('.gcf')).length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, JOB_FILE), 'utf8')).state, 'done');
  });

  it('snapshot (Zigbee diagnosis: weekly, before a channel change): same folder, last 3 kept, no firmware job, busy during an update', async () => {
    const fw = await setup();
    const ids = [];
    for (let i = 0; i < 4; i++) { clock += 1000; ids.push(await fw.snapshot()); }
    assert.equal(st.exports, 4);
    assert.deepEqual(fw.backups().map((b) => b.id), ids.slice(1).reverse());
    assert.equal(fw.job, null, 'no firmware job created');
    assert.equal(fs.existsSync(path.join(ctl, 'fwjob.env')), false);
    st.exportFails = true;
    await assert.rejects(fw.snapshot(), { code: 'backup_failed' });
    st.exportFails = false;
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), 'flasher\n');
    assert.equal(fw.backupReason(), 'service_outdated');
    await assert.rejects(fw.snapshot(), { code: 'service_outdated' });
    fs.writeFileSync(path.join(ctl, 'deconz.caps'), w.caps + '\n');
    w.target = '0x26790700';
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    await assert.rejects(fw.snapshot(), { code: 'busy' });
    assert.equal(await fw.running, 'done');
  });

  it('checksum mismatch: nothing is handed to the watcher', async () => {
    const fw = await setup({ download: async (u, dest) => { fs.writeFileSync(dest, 'evil'); return { status: 200, bytes: 4, sha256: 'ab'.repeat(32) }; } });
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.running, 'checksum_mismatch');
    assert.deepEqual(w.files, []);
    assert.equal(fw.telemetry().job.error.hint, 'retry_later');
    assert.equal(st.up, true, 'deCONZ kept running');
    assert.equal(fs.readdirSync(path.join(state, 'radio-fw')).length, 0);
  });

  it('no backup → no update', async () => {
    st.exportFails = true;
    const fw = await setup();
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.running, 'backup_failed');
    assert.deepEqual(w.files, []);
  });

  it('writing fails twice: second try after a GPIO reset by the host (RaspBee II), then deCONZ keeps the old firmware', async () => {
    const fw = await setup({ model: 'RaspBee II', tty: 'ttyAMA0', hostProfile: { raspbee_reset: true } });
    w.target = '0x26790700';
    w.flashOk = [false, false];
    // der Host beantwortet den Reset-Wunsch
    const origSleep = fw.sleep;
    let resets = 0;
    fw.sleep = async (ms) => {
      const flag = path.join(state, 'raspbee-reset');
      if (fs.existsSync(flag)) { fs.rmSync(flag); resets++; fs.writeFileSync(`${flag}.done`, '{"ok":true}\n'); }
      return origSleep(ms);
    };
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.running, 'flash_failed');
    assert.equal(w.attempts, 2);
    assert.equal(resets, 1);
    const t = fw.telemetry();
    assert.deepEqual(t.job.error, { code: 'flash_failed', hint: 'old_firmware_running' });
    assert.equal(t.installed, '0x26780700');
    assert.equal(zigbee.state(), 'running');
  });

  it('first write fails, second works', async () => {
    const fw = await setup();
    w.target = '0x26790700';
    w.flashOk = [false, true];
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.running, 'done');
    assert.equal(fw.telemetry().job.attempt, 2);
  });

  it('the module does not answer afterwards → module_not_responding with a rescue hint', async () => {
    const fw = await setup();
    w.target = '0x26790700';
    w.flashOk = [false, false];
    w.comesBack = false;
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    assert.equal(await fw.running, 'module_not_responding');
    assert.deepEqual(fw.telemetry().job.error, { code: 'module_not_responding', hint: 'power_cycle_then_retry' });
    assert.equal(zigbee.updating, false);
  });

  it('channel or network changed → network_changed (restore the backup)', async () => {
    const fw = await setup();
    w.target = '0x26790700';
    assert.equal(await fw.start({ version: '0x26790700' }), 'accepted');
    st.panid = 0x4242;
    assert.equal(await fw.running, 'network_changed');
    assert.equal(fw.telemetry().job.error.hint, 'restore_backup');
  });

  it('restart of the gateway: before writing → interrupted; while writing → checked and finished', async () => {
    const fw = await setup();
    const base = { id: 'aabbccddeeff', state: 'running', attempt: 1, module: 'ConBee II', device: 'ttyACM0', from: '0x26780700', to: '0x26790700',
      entry: validEntries(LIST)[0], before: { channel: 15, panid: 0x1a2b, devices: 3, up: 3 }, startedAt: new Date(clock).toISOString(), finishedAt: null, error: null, result: null, backup: null, req: null };
    fs.writeFileSync(path.join(state, JOB_FILE), JSON.stringify({ ...base, step: 'download' }));
    const a = new FirmwareUpdater({ zigbee, client: zigbee.client, stateDir: state, ctlDir: ctl, now: () => clock, sleep, download: downloadOk, list: LIST });
    assert.equal(a.active(), true);
    assert.equal(a.resume(), true);
    assert.equal(a.telemetry().job.error.code, 'interrupted');
    // beim Schreiben unterbrochen, das Modul läuft schon mit der neuen Version
    st.fw = '0x26790700';
    fs.writeFileSync(path.join(state, JOB_FILE), JSON.stringify({ ...base, step: 'flash', req: '0123456789ab' }));
    const b = new FirmwareUpdater({ zigbee, client: zigbee.client, stateDir: state, ctlDir: ctl, now: () => clock, sleep, download: downloadOk, list: LIST });
    assert.equal(b.resume(), true);
    assert.equal(await b.running, 'done');
    assert.equal(fw.reason(), null);
    // eine Firmware, die nicht (mehr) in der Liste steht, wird nie fortgesetzt
    fs.writeFileSync(path.join(state, JOB_FILE), JSON.stringify({ ...base, step: 'flash', entry: { ...base.entry, sha256: 'cd'.repeat(32) } }));
    const c = new FirmwareUpdater({ zigbee, client: zigbee.client, stateDir: state, ctlDir: ctl, now: () => clock, sleep, download: downloadOk, list: LIST });
    assert.equal(c.active(), false);
    assert.equal(c.telemetry().job.error.code, 'interrupted');
  });

  it('restart while writing again: an older version still running → written once more', async () => {
    await setup();
    w.target = '0x26790700';
    const base = { id: 'aabbccddeeff', state: 'running', attempt: 1, module: 'ConBee II', device: 'ttyACM0', from: '0x26780700', to: '0x26790700',
      entry: validEntries(LIST)[0], before: { channel: 15, panid: 0x1a2b, devices: 3, up: 3 }, startedAt: new Date(clock).toISOString(), finishedAt: null, error: null, result: null, backup: null, req: '0123456789ab' };
    fs.writeFileSync(path.join(state, JOB_FILE), JSON.stringify({ ...base, step: 'flash' }));
    const b = new FirmwareUpdater({ zigbee, client: zigbee.client, stateDir: state, ctlDir: ctl, now: () => clock, sleep, download: downloadOk, list: LIST });
    b.resume();
    assert.equal(await b.running, 'done');
    assert.equal(w.attempts, 1);
    assert.equal(b.telemetry().job.attempt, 2);
  });

  it('keeps only the last three backups', async () => {
    const fw = await setup();
    const dir = path.join(state, 'radio-backups');
    fs.mkdirSync(dir, { recursive: true });
    for (const id of ['20260101-000000-aaaaaa', '20260201-000000-bbbbbb', '20260301-000000-cccccc', '20260401-000000-dddddd']) {
      fs.writeFileSync(path.join(dir, `deconz-${id}.tar.gz`), zlib.gzipSync(id));
    }
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
    fw._pruneBackups();
    assert.deepEqual(fw.backups().map((b) => b.id), ['20260401-000000-dddddd', '20260301-000000-cccccc', '20260201-000000-bbbbbb']);
    assert.equal(fw.backups()[0].at, '2026-04-01T00:00:00Z');
  });
});
