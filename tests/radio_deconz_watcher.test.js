'use strict';

// Der Wächter im Dienst deconz (docker-compose.example.yml) als echtes sh-Skript:
// deCONZ starten, Firmware-Aufträge (Sicherung abholen, GCFFlasher) – mit
// Attrappen für deCONZ (/start.sh), GCFFlasher, mknod/chgrp/chmod und /dev.
// Die Compose-Datei des Pi-Images muss denselben Wächter haben (rpi/check-config.sh).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/** Das Skript unter entrypoint (… - |) des Dienstes deconz, ohne Compose-Escapes. */
function watcherScript(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const svc = text.indexOf('\n  deconz:\n');
  assert.ok(svc > 0, 'service deconz');
  const start = text.indexOf('      - |\n', svc) + '      - |\n'.length;
  const lines = [];
  for (const line of text.slice(start).split('\n')) {
    if (!line.startsWith('        ') && line.trim() !== '') break;
    lines.push(line.slice(8));
  }
  return lines.join('\n').replace(/\$\$/g, '$');
}

async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

describe('radio: deCONZ watcher (sh) with firmware jobs', () => {
  let dir; let ctl; let data; let dev; let bin; let child;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-watch-'));
    [ctl, data, dev, bin] = ['ctl', 'data', 'dev', 'bin'].map((n) => path.join(dir, n));
    for (const d of [ctl, data, dev, bin]) fs.mkdirSync(d);
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // mknod legt statt eines Geräteknotens einen Verweis auf /dev/null an (ein echtes Zeichengerät)
    stub('mknod', 'ln -sf /dev/null "$1"');
    stub('chgrp', 'exit 0');
    stub('chmod', 'exit 0');
    stub('start.sh', `echo "$DECONZ_DEVICE $DECONZ_BAUDRATE" >>"${dir}/started"\nexec sleep 1000`);
    stub('GCFFlasher_internal', `echo "$@" >>"${dir}/flasher"\nprintf ' 50%% uploading\\r 100%% uploading\\n'\nif [ -f "${dir}/flash-ok" ]; then echo 'firmware successful written'; else echo 'query bootloader failed'; fi`);
    const script = watcherScript('docker-compose.example.yml')
      .replace('C=/gc-radio', `C=${ctl}`)
      .replace(/\/opt\/deCONZ\//g, `${data}/`)
      .replace(/\/usr\/bin\/GCFFlasher_internal/g, `${bin}/GCFFlasher_internal`)
      .replace(/\/start\.sh/g, `${bin}/start.sh`)
      .replace(/"\/dev\//g, `"${dev}/`)
      .replace(/sleep 2 & wait/, 'sleep 0.1 & wait')
      .replace(/sleep 2; done/, 'sleep 0.1; done')
      .replace(/sleep 8/, 'sleep 0.1');
    assert.doesNotMatch(script, /\/gc-radio|\/opt\/deCONZ|"\/dev\//, 'all paths replaced');
    child = spawn('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore' });
  });
  after(async () => {
    child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) r(); else child.on('exit', r); });
    // die deCONZ-Attrappe (sleep) beendet der Wächter selbst; sicherheitshalber alles Übrige
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('announces its abilities, starts deCONZ on the device of zigbee.env', async () => {
    assert.equal(await until(() => read(path.join(ctl, 'deconz.caps'))), 'fw1\nflasher\n');
    fs.writeFileSync(path.join(ctl, 'zigbee.env'), 'DEVICE=ttyACM0\nDEV=166:0\nBAUD=115200\n');
    await until(() => /^running ttyACM0 \d+/.test(read(path.join(ctl, 'deconz.state'))));
    assert.equal(read(path.join(dir, 'started')), `${dev}/ttyACM0 115200\n`);
  });

  it('backup job: hands deCONZ.tar.gz over to the gateway', async () => {
    fs.writeFileSync(path.join(data, 'deCONZ.tar.gz'), 'GZDATA');
    fs.writeFileSync(path.join(ctl, 'fwjob.env'), 'JOB=aaaaaaaaaaaa\nACTION=backup\n');
    await until(() => /^aaaaaaaaaaaa backup_ok 0 \d+/.test(read(path.join(ctl, 'fwjob.state'))));
    assert.equal(read(path.join(ctl, 'backup.tar.gz')), 'GZDATA');
  });

  it('flash job: checks the SHA-256, stops deCONZ, runs GCFFlasher on that device, starts deCONZ again', async () => {
    const fw = crypto.randomBytes(512);
    const sha = crypto.createHash('sha256').update(fw).digest('hex');
    fs.writeFileSync(path.join(ctl, 'fw-bbbbbbbbbbbb.gcf'), fw);
    // falsche Prüfsumme → abgelehnt, GCFFlasher läuft nicht
    fs.writeFileSync(path.join(ctl, 'fwjob.env'), `JOB=cccccccccccc\nACTION=flash\nFILE=fw-bbbbbbbbbbbb.gcf\nSHA256=${'0'.repeat(64)}\n`);
    await until(() => /^cccccccccccc invalid sha \d+/.test(read(path.join(ctl, 'fwjob.state'))));
    assert.equal(read(path.join(dir, 'flasher')), '');
    // fremder Dateiname → abgelehnt
    fs.writeFileSync(path.join(ctl, 'fwjob.env'), `JOB=dddddddddddd\nACTION=flash\nFILE=../etc/passwd\nSHA256=${sha}\n`);
    await until(() => /^dddddddddddd invalid 1 \d+/.test(read(path.join(ctl, 'fwjob.state'))));
    fs.writeFileSync(path.join(dir, 'flash-ok'), '');
    fs.writeFileSync(path.join(ctl, 'fwjob.env'), `JOB=bbbbbbbbbbbb\nACTION=flash\nFILE=fw-bbbbbbbbbbbb.gcf\nSHA256=${sha}\n`);
    await until(() => /^bbbbbbbbbbbb flash_done 0 \d+/.test(read(path.join(ctl, 'fwjob.state'))));
    assert.equal(read(path.join(dir, 'flasher')), `-t 60 -d ${dev}/ttyACM0 -f ${ctl}/fw-bbbbbbbbbbbb.gcf\n`);
    assert.match(read(path.join(ctl, 'fwjob.log')), /firmware successful written/);
    await until(() => read(path.join(dir, 'started')).split('\n').filter(Boolean).length === 2);
    await until(() => /^running ttyACM0/.test(read(path.join(ctl, 'deconz.state'))));
    // derselbe Auftrag wird nicht noch einmal ausgeführt
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(read(path.join(dir, 'flasher')).split('\n').filter(Boolean).length, 1);
  });

  it('the Pi image runs the same watcher', () => {
    assert.equal(watcherScript('rpi/rootfs/opt/gatecontrol-gateway/docker-compose.yml'), watcherScript('docker-compose.example.yml'));
  });
});
