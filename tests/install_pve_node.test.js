'use strict';

// scripts/install-pve.sh: Node.js im LXC. Ältere Container laufen noch mit
// Node 20 (NodeSource); seit v1.50.2 braucht das Gateway Node >= 22.20, für
// PQ-TLS beim Koppeln Node 24. `update` stellt daher vor dem Einspielen der
// neuen Version das NodeSource-Repo um und hebt nodejs an – bei einem Fehler
// bricht es ab, bevor etwas am Gateway geändert wird.
//
// Teil 1: das Skript im Container (build_node_script) mit Ersatzprogrammen
// für dpkg, node, curl und apt-get. Teil 2: der Ablauf von cmd_update mit
// einem Ersatz für pct, der seine Aufrufe mitschreibt.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'install-pve.sh');

const STUBS = {
  dpkg: `#!/usr/bin/env bash
cat "$FAKE/arch"
`,
  node: `#!/usr/bin/env bash
[ -f "$FAKE/node_version" ] || exit 127
case "$1" in
  -v) cat "$FAKE/node_version" ;;
  -p) cat "$FAKE/openssl" ;;
esac
`,
  curl: `#!/usr/bin/env bash
echo "curl $*" >>"$FAKE/calls"
[ -f "$FAKE/curl_fails" ] && exit 22
# Ausgabe wird an bash weitergereicht (setup_N.x | bash -)
echo 'echo "nodesource-setup" >>"$FAKE/calls"'
`,
  'apt-get': `#!/usr/bin/env bash
echo "apt-get $*" >>"$FAKE/calls"
[ -f "$FAKE/apt_fails" ] && exit 100
[ -f "$FAKE/after_install" ] && cp "$FAKE/after_install" "$FAKE/node_version"
exit 0
`,
};

// Inhalt von build_node_script: das Here-Document mit <<'SCRIPT' (in
// Anführungszeichen, also wörtlich) direkt aus dem Quelltext – ohne Shell.
function nodeScriptText() {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const fn = src.indexOf('build_node_script() {');
  assert.ok(fn >= 0, 'build_node_script() in install-pve.sh');
  const open = `cat >"$out" <<'SCRIPT'\n`;
  const start = src.indexOf(open, fn);
  assert.ok(start >= 0, 'Here-Document in build_node_script');
  const body = start + open.length;
  const end = src.indexOf('\nSCRIPT\n', body);
  assert.ok(end >= 0, 'Ende des Here-Documents');
  return src.slice(body, end + 1);
}

function nodeScript() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-pve-node-'));
  const out = path.join(dir, 'gatecontrol-node.sh');
  fs.writeFileSync(out, nodeScriptText(), { mode: 0o755 });
  return { dir, out };
}

function container({ arch = 'amd64', node = 'v20.19.5', after = 'v24.11.1', openssl = '3.5.4', aptFails = false, curlFails = false } = {}) {
  const { dir, out } = nodeScript();
  const fake = path.join(dir, 'fake');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(fake);
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'arch'), arch + '\n');
  if (node) fs.writeFileSync(path.join(fake, 'node_version'), node + '\n');
  if (after) fs.writeFileSync(path.join(fake, 'after_install'), after + '\n');
  fs.writeFileSync(path.join(fake, 'openssl'), openssl + '\n');
  fs.writeFileSync(path.join(fake, 'calls'), '');
  if (aptFails) fs.writeFileSync(path.join(fake, 'apt_fails'), '');
  if (curlFails) fs.writeFileSync(path.join(fake, 'curl_fails'), '');
  const run = (mode) => spawnSync('bash', [out, mode], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE: fake },
  });
  const calls = () => fs.readFileSync(path.join(fake, 'calls'), 'utf8').split('\n').filter(Boolean);
  const version = () => fs.readFileSync(path.join(fake, 'node_version'), 'utf8').trim();
  return { run, calls, version };
}

describe('install-pve.sh: Node.js im Container (gatecontrol-node.sh)', () => {
  it('check: Node 20 ist zu alt (Exit 3), Node 24 passt (Exit 0)', () => {
    const old = container({ node: 'v20.19.5' }).run('check');
    assert.equal(old.status, 3, old.stderr);
    assert.match(old.stdout, /v20\.19\.5/);
    const ok = container({ node: 'v24.11.1' }).run('check');
    assert.equal(ok.status, 0, ok.stderr);
  });

  it('ensure auf amd64 mit Node 20: NodeSource setup_24.x, apt-get install nodejs, Version und OpenSSL geprüft', () => {
    const c = container({ node: 'v20.19.5' });
    const r = c.run('ensure');
    assert.equal(r.status, 0, r.stderr);
    const calls = c.calls();
    const setup = calls.indexOf('curl -fsSL https://deb.nodesource.com/setup_24.x');
    assert.ok(setup >= 0, calls.join('\n'));
    assert.equal(calls[setup + 1], 'nodesource-setup');
    assert.ok(calls.slice(setup).some((x) => /^apt-get install -y .*nodejs$/.test(x)), calls.join('\n'));
    assert.equal(c.version(), 'v24.11.1');
    assert.match(r.stdout, /Node\.js v24\.11\.1, OpenSSL 3\.5\.4/);
    assert.doesNotMatch(r.stderr, /WARNING/);
  });

  it('ensure ist idempotent: der zweite Lauf ruft weder curl noch apt-get', () => {
    const c = container({ node: 'v20.19.5' });
    assert.equal(c.run('ensure').status, 0);
    const n = c.calls().length;
    const r = c.run('ensure');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /already up to date/);
    assert.equal(c.calls().length, n);
  });

  it('ensure ohne Node (Neuinstallation): installiert Node 24', () => {
    const c = container({ node: null });
    const r = c.run('ensure');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not installed → 24\.x/);
    assert.equal(c.version(), 'v24.11.1');
  });

  it('armhf: Ziel Node 22 (>= 22.20) wie NODE_VERSION_ARMV7 im Dockerfile', () => {
    const old = container({ arch: 'armhf', node: 'v22.12.0', after: 'v22.21.1' });
    const r = old.run('ensure');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(old.calls().includes('curl -fsSL https://deb.nodesource.com/setup_22.x'), old.calls().join('\n'));
    assert.equal(old.version(), 'v22.21.1');
    const ok = container({ arch: 'armhf', node: 'v22.20.0' }).run('check');
    assert.equal(ok.status, 0, ok.stderr);
  });

  it('apt-get scheitert: Exit != 0, Node bleibt unverändert', () => {
    const c = container({ node: 'v20.19.5', aptFails: true });
    const r = c.run('ensure');
    assert.notEqual(r.status, 0);
    assert.equal(c.version(), 'v20.19.5');
  });

  it('NodeSource nicht erreichbar: Exit != 0, kein apt-get install', () => {
    const c = container({ node: 'v20.19.5', curlFails: true });
    const r = c.run('ensure');
    assert.notEqual(r.status, 0);
    assert.ok(!c.calls().some((x) => x.startsWith('apt-get install')), c.calls().join('\n'));
  });

  it('nach dem Install immer noch Node 20 (Paket gepinnt o. ä.): Exit 1 mit Meldung', () => {
    const c = container({ node: 'v20.19.5', after: 'v20.19.5' });
    const r = c.run('ensure');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /node -v reports 'v20\.19\.5'/);
  });

  it('OpenSSL < 3.5: Warnung, kein Abbruch', () => {
    const r = container({ node: 'v24.11.1', openssl: '3.0.15' }).run('ensure');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: OpenSSL 3\.0\.15 < 3\.5/);
  });
});

// ── cmd_update ────────────────────────────────────────────────────────

function update({ current = 'v1.50.1', latest = 'v1.51.0', checkRc = 3, ensureRc = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-pve-update-'));
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(calls, '');
  const harness = `
source "$SCRIPT"
preflight() { :; }
whiptail() { echo "whiptail $*" >>"$CALLS"; return 0; }
sleep() { :; }
curl() { echo "curl $*" >>"$CALLS"; printf '{"version":"%s"}\\n' "\${LATEST#v}"; }
pct() {
  echo "pct $*" >>"$CALLS"
  case "$*" in
    "status "*) return 0 ;;
    "push "*) return 0 ;;
    *"cat /opt/gatecontrol-gateway/.installed_version") echo "$CURRENT" ;;
    *"gatecontrol-node.sh check") return "$CHECK_RC" ;;
    *"gatecontrol-node.sh ensure") return "$ENSURE_RC" ;;
    *"systemctl is-active"*) echo active ;;
  esac
  return 0
}
cmd_update 101
`;
  const harnessFile = path.join(dir, 'harness.sh');
  fs.writeFileSync(harnessFile, harness);
  const r = spawnSync('bash', [harnessFile], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GC_INSTALL_PVE_NO_MAIN: '1',
      SCRIPT,
      CALLS: calls,
      CURRENT: current,
      LATEST: latest,
      CHECK_RC: String(checkRc),
      ENSURE_RC: String(ensureRc),
    },
  });
  return { r, calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}

const idx = (calls, re) => calls.findIndex((c) => re.test(c));

describe('install-pve.sh update: Node.js vor dem Gateway', () => {
  it('Node 20 im Container: erst Node anheben, dann Sicherung und neue Version', () => {
    const { r, calls } = update();
    assert.equal(r.status, 0, r.stderr);
    const push = idx(calls, /^pct push 101 .* \/root\/gatecontrol-node\.sh/);
    const ensure = idx(calls, /gatecontrol-node\.sh ensure$/);
    const backup = idx(calls, /mv \/opt\/gatecontrol-gateway \/opt\/gatecontrol-gateway\.previous/);
    const install = idx(calls, /curl -fsSL 'https:\/\/dl\.activ8\.dev\/callmetechie\/gatecontrol-gateway\/1\.51\.0\/gateway-bundle\.tar\.gz'/);
    assert.ok(push >= 0 && ensure > push, calls.join('\n'));
    assert.ok(backup > ensure, 'Sicherung erst nach dem Node-Upgrade');
    assert.ok(install > backup);
    assert.ok(idx(calls, /rm -f \/root\/gatecontrol-node\.sh/) >= 0, 'Hilfsskript aufgeräumt');
  });

  it('Node-Upgrade scheitert: Abbruch vor Sicherung und Download, klare Meldung', () => {
    const { r, calls } = update({ ensureRc: 1 });
    assert.notEqual(r.status, 0);
    assert.equal(idx(calls, /mv \/opt\/gatecontrol-gateway/), -1, calls.join('\n'));
    assert.equal(idx(calls, /gateway-bundle/), -1);
    assert.equal(idx(calls, /systemctl restart/), -1);
    assert.match(r.stderr, /gateway update was NOT applied/);
    assert.match(r.stderr, /unchanged and keeps running/);
  });

  it('Node aktuell: kein ensure, Update wie bisher', () => {
    const { r, calls } = update({ checkRc: 0 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(idx(calls, /gatecontrol-node\.sh ensure/), -1);
    assert.ok(idx(calls, /dl\.activ8\.dev\/callmetechie\/gatecontrol-gateway\/1\.51\.0\/gateway-bundle/) >= 0);
  });

  it('Gateway schon aktuell, Node aktuell: nichts zu tun (zweiter Lauf)', () => {
    const { r, calls } = update({ current: 'v1.51.0', checkRc: 0 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Already at latest/);
    assert.equal(idx(calls, /^whiptail/), -1);
    assert.equal(idx(calls, /gatecontrol-node\.sh ensure|systemctl restart|gatecontrol-gateway\.previous/), -1, calls.join('\n'));
  });

  it('Gateway schon aktuell (mit altem Skript aktualisiert), aber Node 20: Node anheben und Dienst neu starten', () => {
    const { r, calls } = update({ current: 'v1.51.0', checkRc: 3 });
    assert.equal(r.status, 0, r.stderr);
    const ensure = idx(calls, /gatecontrol-node\.sh ensure$/);
    const restart = idx(calls, /systemctl restart gatecontrol-gateway\.service/);
    assert.ok(ensure >= 0 && restart > ensure, calls.join('\n'));
    assert.equal(idx(calls, /mv \/opt\/gatecontrol-gateway|gateway-bundle/), -1);
  });

  it('Prüfung selbst scheitert (z. B. Container gestoppt): Abbruch, nichts geändert', () => {
    const { r, calls } = update({ checkRc: 255 });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Could not check the Node\.js version/);
    assert.equal(idx(calls, /ensure|gatecontrol-gateway\.previous|gateway-bundle/), -1);
  });

  it('neueste Version von ACTIV.8 (stable/latest.json), nicht von GitHub', () => {
    const { r, calls } = update({ checkRc: 0 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(idx(calls, /^curl -fsSL https:\/\/dl\.activ8\.dev\/callmetechie\/gatecontrol-gateway\/stable\/latest\.json$/) >= 0, calls.join('\n'));
    assert.equal(idx(calls, /github/), -1, calls.join('\n'));
    assert.ok(idx(calls, /echo 'v1\.51\.0' > \/opt\/gatecontrol-gateway\/\.installed_version/) >= 0, 'Tag-Format wie bisher');
  });

  it('ungültige Version in latest.json: Abbruch vor jeder Änderung', () => {
    const { r, calls } = update({ latest: "v1.51.0';reboot;'" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Could not resolve the latest version/);
    assert.equal(idx(calls, /^whiptail|gatecontrol-node\.sh|gateway-bundle|reboot/), -1, calls.join('\n'));
  });
});

describe('install-pve.sh: Downloads über ACTIV.8', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  it('keine Adresse von GitHub für Version, Bundle oder das Skript selbst', () => {
    assert.doesNotMatch(src, /api\.github\.com|raw\.githubusercontent\.com|releases\/download/);
  });
  it('Setup im Container: latest.json und Bundle von dl.activ8.dev', () => {
    assert.match(src, /\$\{DELIVERY_URL\}\/stable\/latest\.json/);
    assert.match(src, /BUNDLE_URL="\$\{DELIVERY_URL\}\/\$\{LATEST_TAG#v\}\/gateway-bundle\.tar\.gz"/);
    assert.match(src, /curl -fsSL \$\{DELIVERY_URL\}\/latest\/install-pve\.sh/);
  });
});
