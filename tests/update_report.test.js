'use strict';

// Bericht nach einem gescheiterten Update (src/update/): schwärzen, aus update-report bzw. aus dem
// update.log einer älteren update.sh lesen, genau einmal senden, Startabbruch selbst melden.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redact, configLiterals } = require('../src/update/redact');
const { UpdateReporter, buildReport, reportFromLog, noteStartFailure, runningUpdate, REPORT_PATH, MAX_LOG } = require('../src/update/report');

const HEX = '0123456789abcdef'.repeat(4);
const WGKEY = `${'Ab1+/x'.repeat(7)}Z=`;
const config = {
  serverUrl: 'https://gate.example.org', apiToken: `gc_gw_${HEX}`, gatewayToken: HEX,
  wg: { privateKey: WGKEY, presharedKey: `${'q'.repeat(43)}=`, publicKey: `${'p'.repeat(43)}=`, serverPublicKey: `${'s'.repeat(43)}=`, endpoint: 'vpn.example.org:51820' },
};
const literals = configLiterals(config);

describe('redact', () => {
  const secret = [
    `GC_API_TOKEN=gc_gw_${HEX}`, `GC_GATEWAY_TOKEN=${HEX}`, `WG_PRIVATE_KEY=${WGKEY}`, `Authorization: Bearer abc.def-123`,
    '"password":"geheim1"', "password: 'geheim1'", 'MQTT_PASS=geheim1', '{\\"token\\":\\"geheim1\\"}', 'api_key = geheim1', 'https://user:geheim1@host.example.net/x',
    `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.${'x'.repeat(20)}`, '-----BEGIN PRIVATE KEY-----\nMIIgeheim1\n-----END PRIVATE KEY-----',
  ];
  for (const s of secret) {
    it(`entfernt: ${s.slice(0, 28).replace(/\n/g, ' ')}…`, () => {
      const out = redact(`vorher ${s} nachher`);
      assert.doesNotMatch(out, /geheim1|abc\.def|0123456789abcdef|Ab1\+|eyJ|MII/);
      assert.match(out, /^vorher .*nachher$/s);
    });
  }
  it('entfernt Server-Name, Domains in Adressen und öffentliche IPs', () => {
    const out = redact('connect gate.example.org vpn.example.org:51820 https://portal.example.net/a 203.0.113.9:443 2001:db8:1::5', { literals });
    assert.doesNotMatch(out, /example|203\.0\.113|2001:db8/);
  });
  it('lässt stehen, was bei der Suche hilft', () => {
    const line = '[2026-12-28T12:34:29+01:00] resolvconf: signature mismatch: /etc/resolv.conf 192.168.2.10 10.8.0.5 ghcr.io/callmetechie/gatecontrol-gateway:latest https://ghcr.io/v2/ node v24.24.0 10:15:30';
    assert.equal(redact(line, { literals }), line);
    assert.equal(redact(`image@sha256:${HEX}`), 'image@sha256:0123456789ab');
  });
});

describe('Bericht aus /state', () => {
  let dir;
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const lastPull = (o = {}) => put('last-pull', JSON.stringify({ request_id: 'r1', pulled_at: 1_700_000_000_000, ok: false, ...o }));
  // wie auf dem Gerät: 46 s vom Beginn bis ok=false, davor der Download
  const oldLog = (body, end = '12:34:29') => [
    '[2026-12-28T12:00:00+01:00] update start request_id=r0', '[2026-12-28T12:01:00+01:00] health ok=true', '[2026-12-28T12:01:00+01:00] wrote last-pull ok=true digest=x',
    '[2026-12-28T12:33:43+01:00] update start request_id=r1', ' f4aff2c0d146 Extracting 3B', ...body,
    `[2026-12-28T${end}+01:00] health ok=false`, '[2026-12-28T12:34:29+01:00] rolling back to ghcr.io/x@sha256:abc', '[2026-12-28T12:34:41+01:00] wrote last-pull ok=false digest=x', '',
  ].join('\n');
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-rep-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('update-report von update.sh', () => {
    lastPull();
    put('update-report', `request_id=r1\ntarget_version=1.67.4\nphase=health\nreason=start_crash\nexit_code=1\noom=false\nrestarts=3\nfailed_at=1700000001\nrolled_back=true\n---\n== Container\nWG_PRIVATE_KEY=${WGKEY}\n---\nresolvconf: signature mismatch`);
    const r = buildReport(dir, { literals, version: '1.67.1' });
    assert.deepEqual([r.request_id, r.target_version, r.running_version, r.phase, r.reason, r.exit_code, r.restarts, r.rolled_back, r.at],
      ['r1', '1.67.4', '1.67.1', 'health', 'start_crash', 1, 3, true, 1_700_000_001_000]);
    assert.match(r.log, /signature mismatch/);
    assert.ok(!r.log.includes(WGKEY));
  });

  it('ältere update.sh: aus update.log, nur der letzte Lauf, ohne Download-Zeilen; schnell gescheitert = Startabbruch', () => {
    lastPull();
    put('update.log', oldLog([' Container gateway-1 Started ']));
    const r = buildReport(dir);
    assert.deepEqual([r.phase, r.reason, r.rolled_back], ['health', 'start_crash', true]);
    assert.doesNotMatch(r.log, /Extracting|request_id=r0/);
    assert.match(r.log, /health ok=false/);
  });

  it('ältere update.sh: nach langer Zeit nicht raten; Download und Speicher erkannt', () => {
    assert.equal(reportFromLog(oldLog([], '12:39:29')).reason, 'unknown');
    assert.equal(reportFromLog(oldLog(['write /var/lib/docker/x: no space left on device'])).reason, 'no_space');
    const pull = oldLog(['[2026-12-28T12:33:50+01:00] pull reported error (continuing)']).replace('health ok=false', 'health ok=true').replace(/.*rolling back.*\n/, '');
    assert.deepEqual([reportFromLog(pull).reason, reportFromLog(pull).rolled_back], ['pull_failed', false]);
  });

  it('gelungenes oder fremdes Update: kein Bericht', () => {
    lastPull({ ok: true });
    put('update.log', oldLog([]).replace('health ok=false', 'health ok=true'));
    assert.equal(buildReport(dir), null);
    lastPull({ request_id: 'r9' });
    put('update.log', oldLog([]));
    assert.equal(buildReport(dir), null);
  });

  it('begrenzt die Länge, Anfang und Ende bleiben', () => {
    lastPull();
    put('update-report', `request_id=r1\nreason=unhealthy\n---\nANFANG\n${'zeile\n'.repeat(20_000)}ENDE`);
    const r = buildReport(dir);
    assert.ok(r.log.length <= MAX_LOG + 10);
    assert.match(r.log, /^ANFANG[\s\S]*ENDE$/);
  });

  function reporter(answers) {
    const posts = [];
    let t = 1_000;
    const logger = { info() {}, warn() {} };
    const r = new UpdateReporter({ stateDir: dir, config, version: '1.67.1', logger, now: () => t, post: async (p, b) => { posts.push([p, b]); return answers.shift() || { ok: true, status: 200 }; } });
    return { r, posts, later: (ms) => { t += ms; } };
  }

  it('sendet genau einmal, auch nach einem Neustart', async () => {
    lastPull(); put('update.log', oldLog([]));
    const a = reporter([]);
    await a.r.tick(); await a.r.tick();
    assert.equal(a.posts.length, 1);
    assert.equal(a.posts[0][0], REPORT_PATH);
    const b = reporter([]);
    await b.r.tick();
    assert.equal(b.posts.length, 0);
  });

  it('älterer Server (404) und Netzfehler: später wieder, nie mit jedem Herzschlag', async () => {
    lastPull(); put('update.log', oldLog([]));
    const a = reporter([{ ok: false, status: null }, { ok: false, status: 404 }]);
    await a.r.tick(); await a.r.tick();
    assert.equal(a.posts.length, 1);
    a.later(6 * 60_000); await a.r.tick();
    a.later(6 * 60_000); await a.r.tick();
    assert.equal(a.posts.length, 2, 'nach 404 lange Pause');
    a.later(7 * 3600_000); await a.r.tick();
    assert.equal(a.posts.length, 3);
  });

  it('Startabbruch während des Updates: hält den Grund fest und meldet ihn selbst', async () => {
    put('update.log', '[2026-12-28T12:33:43+01:00] update start request_id=r1\n Container gateway-1 Started \n');
    assert.equal(runningUpdate(dir), 'r1');
    const posts = [];
    const ok = await noteStartFailure({ stateDir: dir, err: new Error(`wg-quick up: PrivateKey = ${WGKEY} signature mismatch`), version: '1.67.4', config, post: async (p, b) => { posts.push([p, b]); return { ok: true }; } });
    assert.equal(ok, true);
    assert.deepEqual([posts[0][0], posts[0][1].source, posts[0][1].request_id, posts[0][1].target_version, posts[0][1].reason], [REPORT_PATH, 'start', 'r1', '1.67.4', 'start_crash']);
    assert.ok(!JSON.stringify(posts).includes(WGKEY));
    // danach läuft eine Fassung, die Berichte kennt: der Grund steht im Bericht
    lastPull(); put('update.log', oldLog([], '12:39:29'));
    const r = buildReport(dir);
    assert.deepEqual([r.reason, r.target_version], ['start_crash', '1.67.4']);
    assert.match(r.log, /^== Start von 1\.67\.4[\s\S]*signature mismatch/);
  });

  it('Startabbruch ohne Update oder ohne /state: keine Meldung, kein Fehler', async () => {
    const post = async () => assert.fail('keine Meldung erwartet');
    assert.equal(await noteStartFailure({ stateDir: dir, err: new Error('x'), version: '1', config, post }), false);
    put('update.log', oldLog([]));
    assert.equal(await noteStartFailure({ stateDir: dir, err: new Error('x'), version: '1', config, post }), false);
    assert.equal(await noteStartFailure({ stateDir: '/gibt/es/nicht', err: new Error('x'), version: '1', config, post }), false);
  });
});
