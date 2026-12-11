#!/usr/bin/env node
'use strict';

// Hilfsprogramm von tests/live/dhcp-ha-live.js: EIN Gateway (Gateway-Seite DhcpManager + Dienst
// DhcpSupervisor mit dem echten Kea) in seinem eigenen Netz-Namensraum. Gesteuert über stdin (eine Zeile
// JSON je Befehl), berichtet über stdout (eine Zeile JSON je Meldung):
//
//   stdin   { apply: <features.dhcp> }       neue Einstellungen vom „Server“
//   stdout  { post: <Body> }                 Bericht an den Server (Ereignisse, Leases, Zertifikat)
//           { ready: true }                  gestartet
//
// argv: <name> <lanIp> <cidr> <router> <dir> <runDir> <keaBin>

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { DhcpSupervisor } = require('../../src/dhcp/supervisor');
const { DhcpManager } = require('../../src/dhcp/manager');

const [name, lanIp, cidr, router, dir, runDir, keaBin] = process.argv.slice(2);
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let mac = null;
try { mac = fs.readFileSync('/sys/class/net/e0/address', 'utf8').trim(); } catch (_e) { mac = '02:00:00:00:00:01'; }

const reporter = { post: async (p, body) => { send({ post: body, path: p }); return { ok: true, status: 200 }; } };
const mgr = new DhcpManager({
  reporter, stateDir: path.join(dir, 'state'), dir, lan: () => ({ iface: 'e0', lanIp, cidr }), homeRouter: () => router,
  macOf: () => mac, addressCheck: async () => ({ ok: true, mode: 'static', evidence: ['permanent'] }), keaSocket: path.join(runDir, 'ctl', 'kea4.sock'),
});
fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
const sup = new DhcpSupervisor({
  dir, keaBin, runDir, tickMs: 1000, recheckMs: 2000, startGraceMs: 1500, haStatusMs: 1000, haBeatMs: 3000, splitWatchMs: 3000,
  log: () => {}, guardCheck: undefined,
});
sup.start();
mgr.start();
send({ ready: true, name });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch (_e) { return; }
  if (m && 'apply' in m) mgr.apply(m.apply).then(() => send({ applied: true }));
});
async function stop() {
  mgr.stop();
  await sup.stop();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
