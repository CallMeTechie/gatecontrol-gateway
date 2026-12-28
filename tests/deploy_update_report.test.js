'use strict';

// deploy/update.sh: scheitert ein Update, stehen Grund und Protokoll des neuen Containers in
// /state/update-report, bevor zurückgerollt wird. `docker` ist hier ein Skript.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { buildReport } = require('../src/update/report');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'update.sh');
const HEX = '0123456789abcdef'.repeat(4);

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
a="$*"
case "$a" in
  *"config --services"*) printf 'gateway\\nedge\\n' ;;
  *"ps -a -q gateway"*|*"ps -q gateway"*) echo gwcid ;;
  *" pull gateway"*) cat "$FAKE/pull_out" 2>/dev/null; [ -f "$FAKE/pull_wait" ] && { touch "$FAKE/pulling"; exec sleep 20; }; exit "$(cat "$FAKE/pull_rc" 2>/dev/null || echo 0)" ;;
  *"docker-compose.rollback.yml up -d"*) grep -q "gatecontrol-gateway:rollback" "$GC_GW_COMPOSE_DIR/docker-compose.rollback.yml" || exit "$(cat "$FAKE/rollback_rc" 2>/dev/null || echo 0)" ;;
  "inspect --format {{.Image}} gwcid") if grep -q -- "--force-recreate gateway" "$FAKE/calls" && [ ! -f "$FAKE/same_image" ]; then echo sha256:new; else echo sha256:old; fi ;;
  "inspect --format {{if .RepoDigests}}"*) echo ghcr.io/callmetechie/gatecontrol-gateway@sha256:abc ;;
  "inspect --format {{if .State.Health}}{{range"*) echo "1 connect ECONNREFUSED" ;;
  "inspect --format {{if .State.Health}}"*) cat "$FAKE/health" ;;
  "inspect --format {{.State.Status}}"*) cat "$FAKE/state" ;;
  "inspect --format status="*) echo "status=restarting exit=1" ;;
  "logs --tail"*) cat "$FAKE/logs" ;;
  "version --format"*) echo 29.0.0 ;;
esac
exit 0
`;

function setup(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-update-rep-'));
  const d = (n) => path.join(dir, n);
  for (const n of ['fake', 'bin', 'compose', 'state']) fs.mkdirSync(d(n));
  fs.writeFileSync(d('bin/docker'), FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(d('compose/docker-compose.yml'), 'services: {}\n');
  const all = { health: 'unhealthy\n', state: 'running 0 false 0\n', logs: 'zeile\n', calls: '', ...files };
  for (const [k, v] of Object.entries(all)) fs.writeFileSync(d(`fake/${k}`), v);
  fs.writeFileSync(d('state/pending-update'), '{"request_id":"req-1","target_version":"1.67.4"}');
  const opts = { encoding: 'utf8', env: { PATH: `${d('bin')}:${process.env.PATH}`, FAKE: d('fake'), GC_GW_COMPOSE_DIR: d('compose'), GATEWAY_STATE_DIR: d('state'), GC_GW_HEALTH_CEILING: '2' } };
  const read = (n) => { try { return fs.readFileSync(d(n), 'utf8'); } catch { return null; } };
  return {
    d, read, opts, run: () => spawnSync('bash', [SCRIPT], opts), report: () => buildReport(d('state')),
    last: () => JSON.parse(read('state/last-pull')), done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('deploy/update.sh: Bericht nach einem gescheiterten Update', () => {
  it('Absturz beim Start: Exit-Code, Neustarts und Protokoll, geschwärzt, vor dem Rollback', () => {
    const t = setup({ state: 'restarting 1 false 3\n', logs: `Bootstrap failed: signature mismatch\nGC_API_TOKEN=gc_gw_${HEX}\n{"password":"geheim1"}\nkey ${'A'.repeat(43)}=\n` });
    assert.equal(t.run().status, 0);
    const raw = t.read('state/update-report');
    assert.match(raw, /signature mismatch/);
    assert.doesNotMatch(raw, /geheim1|0123456789abcdef|AAAAA/);
    const r = t.report();
    assert.deepEqual([r.phase, r.reason, r.exit_code, r.restarts, r.rolled_back, r.target_version], ['health', 'start_crash', 1, 3, true, '1.67.4']);
    const calls = t.read('fake/calls').split('\n');
    assert.ok(calls.findIndex((c) => c.startsWith('logs ')) < calls.findIndex((c) => /rollback\.yml up/.test(c)));
    assert.equal(t.last().ok, false);
    t.done();
  });

  it('läuft, wird aber nicht gesund', () => {
    const t = setup();
    t.run();
    assert.equal(t.report().reason, 'unhealthy');
    assert.match(t.report().log, /ECONNREFUSED/);
    t.done();
  });

  it('Kernel hat den Container wegen Speichermangel beendet', () => {
    const t = setup({ state: 'restarting 137 true 1\n' });
    t.run();
    assert.deepEqual([t.report().reason, t.report().exit_code, t.report().oom], ['out_of_memory', 137, true]);
    t.done();
  });

  it('Download gescheitert, altes Image läuft weiter: ok=false, Grund, kein Rollback', () => {
    const t = setup({ health: 'healthy\n', pull_rc: '1', same_image: '', pull_out: 'dial tcp: i/o timeout\n' });
    t.run();
    const r = t.report();
    assert.deepEqual([t.last().ok, r.phase, r.reason, r.rolled_back], [false, 'pull', 'pull_failed', false]);
    assert.match(r.log, /i\/o timeout/);
    assert.doesNotMatch(t.read('fake/calls'), /rollback\.yml/);
    t.done();
  });

  it('kein Speicherplatz', () => {
    const t = setup({ health: 'healthy\n', pull_rc: '1', same_image: '', pull_out: 'write /x: no space left on device\n' });
    t.run();
    assert.equal(t.report().reason, 'no_space');
    t.done();
  });

  it('Rollback ohne Registry: mit dem lokal festgehaltenen Image', () => {
    const t = setup({ rollback_rc: '1' });
    t.run();
    assert.match(t.read('fake/calls'), /^tag sha256:old gatecontrol-gateway:rollback$/m);
    assert.match(t.read('compose/docker-compose.rollback.yml'), /gateway:\n {4}image: gatecontrol-gateway:rollback\n {2}edge:/);
    assert.equal(t.report().rolled_back, true);
    t.done();
  });

  it('gelungen: kein Bericht, ein alter verschwindet', () => {
    const t = setup({ health: 'healthy\n' });
    fs.writeFileSync(t.d('state/update-report'), 'alt');
    t.run();
    assert.equal(t.last().ok, true);
    assert.equal(t.read('state/update-report'), null);
    t.done();
  });

  it('Zeitlimit von systemd (SIGTERM) während des Downloads: Grund und last-pull, Container unberührt', async () => {
    const t = setup({ pull_wait: '' });
    const child = spawn('bash', [SCRIPT], { ...t.opts, detached: true, stdio: 'ignore' });
    const exit = new Promise((r) => child.on('exit', r));
    while (!fs.existsSync(t.d('fake/pulling'))) await new Promise((r) => setTimeout(r, 50));
    process.kill(-child.pid, 'SIGTERM'); // wie systemd: an alle Prozesse des Dienstes
    assert.equal(await exit, 0);
    assert.deepEqual([t.last().ok, t.report().phase, t.report().reason], [false, 'pull', 'interrupted']);
    assert.doesNotMatch(t.read('fake/calls'), /up -d/);
    t.done();
  });
});

describe('healthcheck.js: gateway.env da, aber nicht lesbar', () => {
  const HC = path.join(__dirname, '..', 'src', 'healthcheck.js');
  it('ist nicht gesund und sagt warum – statt als „wartet auf Einrichtung“ zu gelten', () => {
    // ein Ordner statt der Datei: auch für root nicht lesbar (EISDIR)
    const r = spawnSync(process.execPath, [HC], { encoding: 'utf8', env: { ...process.env, GATEWAY_ENV_PATH: os.tmpdir() } });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /not readable \(EISDIR\)/);
  });
});
