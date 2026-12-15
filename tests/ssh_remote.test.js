'use strict';
// Fernwartung per SSH (src/ssh/remoteSsh.js): features.ssh prüfen, Wunsch + Flag für gatecontrol-ssh,
// Proxmox-LXC direkt, Telemetrie mit Host-Key-Fingerprint aus ssh-status. Schlüssel werden zur Laufzeit erzeugt.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RemoteSsh, normalizeSsh, fingerprintOf, usableIpv4, nativeLxc } = require('../src/ssh/remoteSsh');
const { FeatureManager } = require('../src/features/manager');

function pubLine(comment = 'gatecontrol:server') {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const str = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const blob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64');
  return { line: `ssh-ed25519 ${blob}${comment ? ' ' + comment : ''}`, blob };
}

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ssh-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const HUB = '192.0.2.1';
const VPN = '192.0.2.5';
const rpi = (o = {}) => new RemoteSsh({ stateDir: dir, hostProfile: { ssh_start: true }, tunnelIp: VPN, native: false, ...o });
const read = (n) => fs.readFileSync(path.join(dir, n), 'utf8');
const exists = (n) => fs.existsSync(path.join(dir, n));

describe('normalizeSsh', () => {
  it('nimmt nur ed25519-Zeilen ohne Optionen, höchstens zwei, und eine IPv4 des Hubs', () => {
    const a = pubLine();
    const b = pubLine('');
    const ok = normalizeSsh({ enabled: true, keys: [a.line, b.line], from: [HUB] });
    assert.equal(ok.enabled, true);
    assert.equal(ok.from, HUB);
    assert.deepEqual(ok.keys.map((k) => k.line), [`ssh-ed25519 ${a.blob}`, `ssh-ed25519 ${b.blob}`]);
    assert.equal(ok.keys[0].fp, fingerprintOf(a.blob));
    assert.equal(normalizeSsh({ enabled: true, keys: [a.line], from: HUB }).from, HUB, 'auch als Zeichenkette');
    const off = (raw) => assert.equal(normalizeSsh(raw).enabled, false, String(JSON.stringify(raw)).slice(0, 80));
    off(undefined);
    off({ enabled: false, keys: [a.line], from: [HUB] });
    off({ enabled: true, keys: [], from: [HUB] });
    off({ enabled: true, keys: [a.line, b.line, pubLine().line], from: [HUB] });
    off({ enabled: true, keys: [`from="0.0.0.0/0" ${a.line}`], from: [HUB] });
    off({ enabled: true, keys: [`command="/bin/sh" ${a.line}`], from: [HUB] });
    off({ enabled: true, keys: [a.line.replace('gatecontrol:server', 'evil\nkey=x')], from: [HUB] });
    off({ enabled: true, keys: [a.line + ' extra'], from: [HUB] });
    off({ enabled: true, keys: ['ssh-rsa AAAAB3NzaC1yc2E gatecontrol:server'], from: [HUB] });
    off({ enabled: true, keys: [a.line], from: ['0.0.0.0'] });
    off({ enabled: true, keys: [a.line], from: ['127.0.0.1'] });
    off({ enabled: true, keys: [a.line], from: ['192.0.2.1\nkey=x'] });
    off({ enabled: true, keys: [a.line], from: [] });
  });

  it('Fingerprint wie ssh-keygen -l (SHA256, Base64 ohne Auffüllung)', () => {
    const fp = fingerprintOf(pubLine().blob);
    assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('usableIpv4: keine führenden Nullen, kein Loopback/Multicast', () => {
    assert.equal(usableIpv4('192.0.2.1'), true);
    for (const x of ['010.0.0.1', '127.0.0.1', '224.0.0.1', '255.255.255.255', '0.1.2.3', '::1', 'gw', '']) assert.equal(usableIpv4(x), false, x);
  });
});

describe('RemoteSsh: Pi-Image (Wunsch + Flag für gatecontrol-ssh.path)', () => {
  it('schreibt ssh.want und ssh-apply – nach dem Start einmal, danach nur bei Änderung', () => {
    const k = pubLine();
    const s = rpi();
    assert.equal(s.capable(), true);
    s.apply({ enabled: true, keys: [k.line], from: [HUB] });
    assert.equal(read('ssh.want'), `v=1\nenabled=1\nfrom=${HUB}\nlisten=${VPN}\nkey=ssh-ed25519 ${k.blob}\n`);
    assert.ok(exists('ssh-apply'));
    fs.unlinkSync(path.join(dir, 'ssh-apply'));
    s.apply({ enabled: true, keys: [k.line], from: [HUB] });
    assert.ok(!exists('ssh-apply'), 'gleicher Wunsch: kein neues Flag');
    // ein neuer Prozess (Neustart): einmal anwenden – sshd lauscht erst mit dem Tunnel auf der VPN-Adresse
    rpi().apply({ enabled: true, keys: [k.line], from: [HUB] });
    assert.ok(exists('ssh-apply'));
  });

  it('nie eingeschaltet: schreibt nichts; ausgeschaltet nach an: enabled=0 + Flag', () => {
    const s = rpi();
    s.apply(undefined);
    assert.ok(!exists('ssh.want') && !exists('ssh-apply'));
    s.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    fs.unlinkSync(path.join(dir, 'ssh-apply'));
    s.apply({ enabled: false });
    assert.equal(read('ssh.want'), 'v=1\nenabled=0\n');
    assert.ok(exists('ssh-apply'));
    // features fehlt ganz (älterer Server / ausgeschaltet): ebenso aus
    const t = rpi();
    t.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    const m = new FeatureManager({ netwatch: { apply() {} }, inetq: { apply() {} }, presence: { apply() {} }, ups: { apply() {} }, ssh: t });
    m.apply({});
    assert.equal(read('ssh.want'), 'v=1\nenabled=0\n');
  });

  it('ohne VPN-Adresse bleibt es aus', () => {
    const s = rpi({ tunnelIp: '' });
    s.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    assert.ok(!exists('ssh.want'));
    assert.equal(s.telemetry().enabled, false);
  });

  it('Docker/Synology: keine Fähigkeit, keine Datei, keine Telemetrie', () => {
    const s = new RemoteSsh({ stateDir: dir, hostProfile: null, tunnelIp: VPN, native: false });
    assert.equal(s.capable(), false);
    s.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(s.telemetry(), null);
    const m = new FeatureManager({ netwatch: { telemetry: () => ({}) }, inetq: { telemetry: () => ({}) }, presence: { telemetry: () => ({}) }, ups: { telemetry: () => null, featureTelemetry: () => ({}) }, ssh: s });
    const t = m.telemetry();
    assert.ok(!t.capabilities.includes('ssh-remote'));
    assert.equal(t.features.ssh, undefined);
  });
});

describe('RemoteSsh: Telemetrie aus ssh-status', () => {
  const status = (o) => fs.writeFileSync(path.join(dir, 'ssh-status'), Object.entries({ v: 1, at: 1700000000, platform: 'rpi', enabled: 1, sshd: 'active', listen: 'vpn', own_keys: 0, applied: '', host_ed25519: '', error: '', ...o }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');

  it('pending → active (alle Schlüssel bestätigt), Host-Key-Fingerprint, nie mehr als nötig', () => {
    const k = pubLine();
    const s = rpi();
    s.apply({ enabled: true, keys: [k.line], from: [HUB] });
    assert.equal(s.telemetry().state, 'pending');
    const hk = fingerprintOf(pubLine().blob);
    status({ applied: fingerprintOf(k.blob), host_ed25519: hk });
    const t = s.telemetry();
    assert.equal(t.state, 'active');
    assert.deepEqual(t.applied, [fingerprintOf(k.blob)]);
    assert.deepEqual(t.hostKey, { alg: 'ssh-ed25519', sha256: hk.slice(7) });
    assert.equal(t.listen, 'vpn');
    assert.equal(t.sshd, 'active');
    assert.equal(t.ownKeys, 0);
    assert.equal(t.at, 1700000000000);
    assert.equal(t.platform, 'rpi');
    const m = new FeatureManager({ netwatch: { telemetry: () => ({}) }, inetq: { telemetry: () => ({}) }, presence: { telemetry: () => ({}) }, ups: { telemetry: () => null, featureTelemetry: () => ({}) }, ssh: s });
    const mt = m.telemetry();
    assert.ok(mt.capabilities.includes('ssh-remote'));
    assert.equal(mt.features.ssh.state, 'active');
  });

  it('Rotation: erst active, wenn beide Schlüssel angewendet sind', () => {
    const a = pubLine();
    const b = pubLine();
    const s = rpi();
    s.apply({ enabled: true, keys: [a.line, b.line], from: [HUB] });
    status({ applied: fingerprintOf(a.blob) });
    assert.equal(s.telemetry().state, 'pending');
    status({ applied: `${fingerprintOf(a.blob)},${fingerprintOf(b.blob)}` });
    assert.equal(s.telemetry().state, 'active');
  });

  it('Fehler des Skripts nur als bekannter Code; Unsinn wird nicht gemeldet', () => {
    const s = rpi();
    s.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    status({ error: 'listen_missing', applied: '' });
    assert.equal(s.telemetry().state, 'error');
    assert.equal(s.telemetry().error, 'listen_missing');
    status({ error: '<script>', host_ed25519: 'SHA256:kaputt', applied: 'x,y', sshd: 'boom' });
    const t = s.telemetry();
    assert.equal(t.error, null);
    assert.equal(t.hostKey, null);
    assert.deepEqual(t.applied, []);
    assert.equal(t.sshd, null);
    fs.writeFileSync(path.join(dir, 'ssh-status'), 'x'.repeat(5000));
    assert.equal(s.telemetry().hostKey, null, 'zu groß: ignoriert');
  });
});

describe('RemoteSsh: Proxmox-LXC (nativ, root)', () => {
  it('ruft gatecontrol-ssh direkt auf, nacheinander, mit LXC-Umgebung', async () => {
    const calls = [];
    const s = new RemoteSsh({ stateDir: dir, hostProfile: null, tunnelIp: VPN, native: true, run: async (env) => { calls.push(env); return true; } });
    assert.equal(s.capable(), true);
    await s.apply({ enabled: true, keys: [pubLine().line], from: [HUB] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].GC_SSH_PLATFORM, 'lxc');
    assert.equal(calls[0].GC_SSH_STATE_DIR, dir);
    assert.ok(!exists('ssh-apply'), 'kein Flag im LXC');
    assert.match(read('ssh.want'), /^v=1\nenabled=1\n/);
  });

  it('erkennt den LXC nur nativ als root (nicht im Docker-Container)', () => {
    const base = { readFile: () => 'lxc\n', exists: (f) => f !== '/.dockerenv', uid: () => 0 };
    assert.equal(nativeLxc(base), true);
    assert.equal(nativeLxc({ ...base, uid: () => 1000 }), false);
    assert.equal(nativeLxc({ ...base, exists: () => true }), false);
    assert.equal(nativeLxc({ ...base, readFile: () => 'docker' }), false);
    assert.equal(nativeLxc({ ...base, readFile: () => { throw new Error('ENOENT'); } }), false);
  });
});
