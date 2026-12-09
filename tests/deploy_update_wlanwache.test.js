'use strict';

// deploy/update.sh: der Funk-Sensor wlanwache (docs/wlanguard.md) läuft mit dem Gateway-Image – ist sein
// Container auf dem Host angelegt, zieht er nach einem gelungenen Update mit und geht beim Rollback auf
// dasselbe alte Image zurück. `docker` ist hier ein Skript, das seine Aufrufe mitschreibt.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'update.sh');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
a="$*"
case "$a" in
  *"config --services"*) cat "$FAKE/services" ;;
  *"ps -a -q wlanwache"*) cat "$FAKE/wlan_cid" 2>/dev/null || true ;;
  *"ps -q gateway"*) echo gwcid ;;
  "inspect --format {{.Image}} gwcid") echo sha256:gwimage ;;
  "inspect --format {{if .RepoDigests}}"*) echo ghcr.io/callmetechie/gatecontrol-gateway@sha256:abc ;;
  "inspect --format {{if .State.Health}}"*) cat "$FAKE/health" ;;
esac
exit 0
`;

function setup({ services = 'gateway\nedge\nmqtt\nwlanwache\n', container = true, health = 'healthy' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-update-wl-'));
  const fake = path.join(dir, 'fake');
  const bin = path.join(dir, 'bin');
  const compose = path.join(dir, 'compose');
  const state = path.join(dir, 'state');
  for (const d of [fake, bin, compose, state]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(compose, 'docker-compose.yml'), 'services: {}\n');
  fs.writeFileSync(path.join(fake, 'services'), services);
  fs.writeFileSync(path.join(fake, 'health'), health + '\n');
  fs.writeFileSync(path.join(fake, 'calls'), '');
  if (container) fs.writeFileSync(path.join(fake, 'wlan_cid'), 'wlcid\n');
  fs.writeFileSync(path.join(state, 'pending-update'), '{"request_id":"req-9"}');
  const run = () => spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE: fake, GC_GW_COMPOSE_DIR: compose, GATEWAY_STATE_DIR: state, GC_GW_HEALTH_CEILING: '2' },
  });
  const calls = () => fs.readFileSync(path.join(fake, 'calls'), 'utf8').split('\n').filter(Boolean);
  const override = () => { try { return fs.readFileSync(path.join(compose, 'docker-compose.rollback.yml'), 'utf8'); } catch { return null; } };
  return { run, calls, override, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('deploy/update.sh: Funk-Sensor wlanwache zieht mit dem Gateway-Image mit', () => {
  it('Container angelegt: nach dem Gateway neu angelegt', () => {
    const t = setup();
    assert.equal(t.run().status, 0);
    const c = t.calls();
    const gw = c.findIndex((x) => /up -d --force-recreate gateway$/.test(x));
    const wl = c.findIndex((x) => /--profile wlanwache .* up -d --no-deps wlanwache$/.test(x));
    assert.ok(gw >= 0 && wl > gw, c.join('\n'));
    t.cleanup();
  });

  it('kein Container auf dem Host (Synology, Pi ohne Stick): nichts', () => {
    const t = setup({ container: false });
    assert.equal(t.run().status, 0);
    assert.ok(!t.calls().some((x) => /up -d .*wlanwache/.test(x)));
    t.cleanup();
  });

  it('Rollback: wlanwache auf dasselbe alte Image wie Gateway und Edge', () => {
    const t = setup({ health: 'unhealthy' });
    assert.equal(t.run().status, 0);
    assert.match(t.override(), /wlanwache:\n {4}image: ghcr\.io\/callmetechie\/gatecontrol-gateway@sha256:abc/);
    assert.ok(t.calls().some((x) => /--profile wlanwache .*-f .*docker-compose\.rollback\.yml up -d --force-recreate gateway edge wlanwache$/.test(x)), t.calls().join('\n'));
    t.cleanup();
  });
});
