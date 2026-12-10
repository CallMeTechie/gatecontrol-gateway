#!/usr/bin/env node
'use strict';

// Live-Test des Selbsttests „Was dieses Gateway kann“ (docs/platform-check.md) gegen den echten
// Kernel – NUR in eigenem Netz- und Mount-Namensraum als root ausführen (legt Schnittstellen an):
//
//   sudo unshare -nm node tests/live/platform-check-live.js
//   sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/platform-check-live.js
//
// Aufbau: Heimnetz-Schnittstelle lan0 (veth) mit 198.51.100.20/24, Heimrouter 198.51.100.1
// (RFC 5737). Geprüft wird, dass jeder Lauf das Netz unverändert zurücklässt – Regeln, Routen
// aller Tabellen (IPv4; die IPv6-Link-Local-Adressen der veth kommen vom Kernel verzögert und
// haben mit dem Selbsttest nichts zu tun), Adressen, iptables (nat/filter), nft, geladene
// x_tables-Tabellen –, auch mit
// einem DHCP-Dienst im Netz und bei Abbruch zu verschiedenen Zeitpunkten.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { execFile, execFileSync } = require('node:child_process');
const { PlatformCheck } = require('../../src/platform/selftest');

const LAN = { iface: 'lan0', lanIp: '198.51.100.20', cidr: '198.51.100.0/24' };
const ROUTER = '198.51.100.1';

function sh(cmd, args) { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
function quiet(cmd, args) { try { return sh(cmd, args); } catch (e) { return `(${cmd} ${args.join(' ')}: ${String(e.stderr || e.message).trim().split('\n')[0]})`; } }

// Werkzeuge: `keepalived` gibt es auf dem CI-Rechner nicht – ein Platzhalter, der nur die
// Version meldet (die Probe startet keepalived nie); `iptables` wahlweise legacy
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-pc-live-'));
fs.writeFileSync(path.join(bin, 'keepalived'), '#!/bin/sh\necho "Keepalived v0 (Platzhalter)"\n', { mode: 0o755 });
if (process.env.GC_LIVE_IPTABLES) {
  const real = sh('sh', ['-c', `command -v ${process.env.GC_LIVE_IPTABLES}`]).trim();
  fs.symlinkSync(real, path.join(bin, 'iptables'));
}
process.env.PATH = `${bin}:${process.env.PATH}`;

// eigenes sysfs (MAC der Schnittstelle im neuen Namensraum), Heimnetz
sh('mount', ['-t', 'sysfs', 'none', '/sys']);
sh('ip', ['link', 'set', 'lo', 'up']);
sh('ip', ['link', 'add', 'lan0', 'type', 'veth', 'peer', 'name', 'peer0']);
sh('ip', ['link', 'set', 'lan0', 'up']);
sh('ip', ['link', 'set', 'peer0', 'up']);
sh('ip', ['addr', 'add', '198.51.100.20/24', 'dev', 'lan0']);
sh('ip', ['addr', 'add', `${ROUTER}/32`, 'dev', 'peer0']);
sh('ip', ['route', 'add', 'default', 'via', ROUTER, 'dev', 'lan0']);
// wie auf einem Docker-Host: die nat-Tabelle ist schon da
if (process.env.GC_LIVE_NAT !== 'absent') {
  quiet('iptables', ['-t', 'nat', '-N', 'GC_LIVE']);
  quiet('iptables', ['-t', 'nat', '-X', 'GC_LIVE']);
}

// der Schnappschuss selbst darf nichts anlegen: legacy-iptables nur in schon geladenen Tabellen
const legacy = /legacy/.test(quiet('iptables', ['-V']));
const snap = () => {
  const names = quiet('cat', ['/proc/net/ip_tables_names']);
  return [
    names, quiet('ip', ['rule']), quiet('ip', ['-4', 'route', 'show', 'table', 'all']), quiet('ip', ['-4', 'addr']),
    !legacy || /^nat$/m.test(names) ? quiet('iptables', ['-t', 'nat', '-S']) : '(nat nicht geladen)',
    quiet('nft', ['list', 'ruleset']),
  ].join('\n----\n');
};

const io = { exec: (b, a) => new Promise((r) => execFile(b, a, { timeout: 6000 }, (e, so, se) => r({ ok: !e, stdout: so || '', stderr: se || (e ? e.message : ''), code: e ? (e.code ?? 1) : 0 }))) };
const make = () => new PlatformCheck({ io, lan: () => LAN, homeRouter: () => ROUTER, informWaitMs: 800 });

function responder() {
  // ein DHCP-Dienst, der DHCPINFORM mit DHCPACK beantwortet (Server-Kennung = Heimrouter)
  const s = dgram.createSocket('udp4');
  let n = 0;
  s.on('message', (m) => {
    if (m[0] !== 1) return;
    n += 1;
    const r = Buffer.alloc(300);
    r[0] = 2; r[1] = 1; r[2] = 6;
    m.copy(r, 4, 4, 8);
    r.writeUInt32BE(0x63825363, 236);
    Buffer.from([53, 1, 5, 54, 4, 198, 51, 100, 1, 255]).copy(r, 240);
    s.send(r, 68, [...m.subarray(12, 16)].join('.'));
  });
  return new Promise((resolve) => s.bind(67, '0.0.0.0', () => resolve({ close: () => new Promise((c) => s.close(c)), count: () => n })));
}

(async () => {
  const base = snap();
  const check = (label) => {
    const now = snap();
    if (now !== base) { console.error(`--- vorher\n${base}\n--- nachher (${label})\n${now}`); }
    assert.equal(now, base, `${label}: Netz verändert`);
    console.log(`ok – ${label}: Netz unverändert`);
  };

  // 1. ganzer Lauf
  let pc = make();
  await pc.runAll('start');
  let r = pc.platformCheck();
  console.log(JSON.stringify({ routing: r.routing, vip: r.vip, dhcp: r.dhcp, dhcpServers: r.dhcpServers }));
  assert.equal(r.routing.ok, true);
  if (process.env.GC_LIVE_NAT !== 'absent') assert.ok(!r.routing.hints.includes('nat_not_loaded'), 'Prüfkette in der vorhandenen nat-Tabelle');
  else assert.ok(r.routing.hints.includes('nat_not_loaded'));
  assert.equal(r.vip.ok, true);
  assert.equal(r.dhcp.ok, true);
  assert.equal(r.dhcpServers.ok, true);
  check('Lauf ohne DHCP-Dienst');

  // 2. mit DHCP-Dienst im Netz: Port 67 belegt, der Dienst wird gefunden (als Heimrouter)
  const d = await responder();
  pc = make();
  await pc.runAll('start');
  r = pc.platformCheck();
  await d.close();
  assert.equal(r.dhcp.reason, 'port_busy');
  assert.deepEqual(r.dhcpServers.servers, [{ router: true, vendor: null }]);
  assert.equal(d.count(), 1, 'genau ein DHCPINFORM');
  check('Lauf mit DHCP-Dienst');

  // 3. Abbruch zu verschiedenen Zeitpunkten
  for (const ms of [0, 15, 40, 80, 150, 300, 600]) {
    pc = make();
    const run = pc.runAll('start');
    await new Promise((res) => setTimeout(res, ms));
    await pc.stop();
    await run;
    check(`Abbruch nach ${ms} ms`);
  }
  fs.rmSync(bin, { recursive: true, force: true });
  console.log('platform-check live: alles gut');
})().catch((err) => { console.error(err); process.exit(1); });
