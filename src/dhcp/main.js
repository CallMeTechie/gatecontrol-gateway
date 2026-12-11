'use strict';

// Einstieg des Dienstes „dhcp“ (DHCP-Rolle, docs/dhcp.md) – eigener Container mit dem Gateway-Image:
// Host-Netz, nur NET_RAW (Kea sendet mit Raw-Sockets an Geräte ohne Adresse) und NET_BIND_SERVICE
// (Ports 67 und 68), schreibgeschützt, kein Zugriff auf Server oder Tunnel. Gesteuert über das Volume
// dhcp-data (/gc-dhcp) – Einzelheiten in supervisor.js.
//
// Ohne Wunsch des Gateways (want.json fehlt oder mode 'off') bleibt Kea aus; der Dienst schreibt dann
// nur alle 5 s seinen Zustand (für den Healthcheck und die Anzeige „Dienst dhcp bereit“).

const { DhcpSupervisor } = require('./supervisor');

const DIR = process.env.GC_DHCP_DIR || '/gc-dhcp';
const KEA = process.env.GC_KEA_BIN || 'kea-dhcp4';
const RUN = process.env.GC_KEA_RUN_DIR || '/run/kea';

function log(level, extra, msg) {
  // eine Zeile JSON wie pino, ohne Abhängigkeit
  const lv = level === 'warn' ? 40 : 30;
  process.stdout.write(JSON.stringify({ level: lv, time: Date.now(), name: 'dhcp', msg, ...(extra || {}) }) + '\n');
}

const sup = new DhcpSupervisor({ dir: DIR, keaBin: KEA, runDir: RUN, log, passOutput: true });
sup.start();
log('info', { dir: DIR }, 'dhcp service started');

let stopping = false;
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log('info', { sig }, 'dhcp service stopping');
  try { await sup.stop(); } catch (_e) { /* best effort */ }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
