'use strict';

// deploy/update.sh: nach einem gelungenen Gateway-Update startet es auf dem
// Raspberry-Pi-Image gatecontrol-host-update.service (Host-Teile aus dem neuen
// Image, docs/deployment/raspberry-pi.md) – ohne zu warten; nach einem Rollback
// und ohne den Host-Updater (Synology, Linux, Pi ohne Nachrüstung) nicht.
// `docker` und `systemctl` sind Skripte, die ihre Aufrufe mitschreiben.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'update.sh');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >>"$FAKE/calls"
case "$*" in
  *"config --services"*) printf 'gateway\\nedge\\nmqtt\\n' ;;
  *"ps -q gateway"*) echo gwcid ;;
  "inspect --format {{.Image}} gwcid") echo sha256:gwimage ;;
  "inspect --format {{if .RepoDigests}}"*) echo ghcr.io/callmetechie/gatecontrol-gateway@sha256:abc ;;
  "inspect --format {{if .State.Health}}"*) cat "$FAKE/health" ;;
esac
exit 0
`;
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
echo "systemctl $*" >>"$FAKE/calls"
[ -f "$FAKE/systemctl_fails" ] && exit 1
exit 0
`;

function setup({ health = 'healthy', updater = true, systemctlFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-update-host-'));
  const fake = path.join(dir, 'fake');
  const bin = path.join(dir, 'bin');
  const compose = path.join(dir, 'compose');
  const state = path.join(dir, 'state');
  for (const d of [fake, bin, compose, state]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), FAKE_SYSTEMCTL, { mode: 0o755 });
  fs.writeFileSync(path.join(compose, 'docker-compose.yml'), 'services: {}\n');
  fs.writeFileSync(path.join(fake, 'health'), health + '\n');
  fs.writeFileSync(path.join(fake, 'calls'), '');
  if (systemctlFails) fs.writeFileSync(path.join(fake, 'systemctl_fails'), '');
  const updaterPath = path.join(dir, 'gatecontrol-host-update');
  if (updater) fs.writeFileSync(updaterPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'pending-update'), '{"request_id":"req-1"}');
  const run = () => spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`, FAKE: fake, GC_GW_COMPOSE_DIR: compose, GATEWAY_STATE_DIR: state,
      GC_GW_HEALTH_CEILING: '2', GC_GW_HOST_UPDATER: updaterPath,
    },
  });
  const calls = () => fs.readFileSync(path.join(fake, 'calls'), 'utf8').split('\n').filter(Boolean);
  const lastPull = () => JSON.parse(fs.readFileSync(path.join(state, 'last-pull'), 'utf8'));
  const log = () => fs.readFileSync(path.join(state, 'update.log'), 'utf8');
  return { run, calls, lastPull, log };
}

describe('deploy/update.sh: host parts of the Pi image follow a good update', () => {
  it('good update: gatecontrol-host-update.service is queued (no wait), after last-pull', () => {
    const t = setup();
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(t.lastPull().ok, true);
    const calls = t.calls();
    const host = calls.indexOf('systemctl start --no-block gatecontrol-host-update.service');
    const gw = calls.findIndex((c) => /up -d --force-recreate gateway$/.test(c));
    assert.ok(host > gw && gw >= 0, calls.join('\n'));
    assert.match(t.log(), /wrote last-pull ok=true[\s\S]*host parts: gatecontrol-host-update queued/);
  });

  it('after a rollback the host parts are left alone', () => {
    const t = setup({ health: 'unhealthy' });
    assert.equal(t.run().status, 0);
    assert.equal(t.lastPull().ok, false);
    assert.ok(!t.calls().some((c) => c.startsWith('systemctl')), t.calls().join('\n'));
  });

  it('without the host updater (Synology, Linux, Pi not yet retrofitted): nothing', () => {
    const t = setup({ updater: false });
    assert.equal(t.run().status, 0);
    assert.equal(t.lastPull().ok, true);
    assert.ok(!t.calls().some((c) => c.startsWith('systemctl')));
  });

  it('a failing systemctl does not turn a good update into a failed one', () => {
    const t = setup({ systemctlFails: true });
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(t.lastPull().ok, true);
    assert.match(t.log(), /host parts: could not start gatecontrol-host-update/);
  });
});
