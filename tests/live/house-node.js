#!/usr/bin/env node
'use strict';

// Ein „Gateway“ des Live-Tests tests/live/house-live.js: der echte HouseManager (src/house/house.js) in einem
// Netz-Namensraum. Steuerung über stdin (eine JSON-Zeile je Befehl), Antworten als JSON-Zeilen auf stdout.
//
//   { cmd: 'apply', house, uplink: { router, address, prefix }, failover }   features.house anwenden
//   { cmd: 'uplink', failover }                                             Notleitung aktiv / wieder normal
//   { cmd: 'tick' }                                                         einen Takt jetzt
//   { cmd: 'telemetry' }                                                    → { telemetry, events }
//   { cmd: 'stop' }                                                         wie beim Beenden des Gateways
//
// Umgebung: GC_LIVE_IFACE, GC_LIVE_LAN_IP, GC_LIVE_CIDR, GC_LIVE_STATE (State-Ordner), GC_HOUSE_RUN_DIR.

const readline = require('node:readline');
const { execFile } = require('node:child_process');
const { HouseManager } = require('../../src/house/house');

const io = { exec: (bin, args) => new Promise((r) => execFile(bin, args, { timeout: 6000 }, (e, so, se) => r({ ok: !e, stdout: so || '', stderr: se || (e ? e.message : ''), code: e ? (e.code ?? 1) : 0 }))) };
let uplink = { applied: null, failover: false };
const events = [];
const mgr = new HouseManager({
  io,
  lan: () => ({ iface: process.env.GC_LIVE_IFACE, lanIp: process.env.GC_LIVE_LAN_IP, cidr: process.env.GC_LIVE_CIDR }),
  uplink: () => uplink,
  platform: () => ({ routing: { ok: true }, vip: { ok: true } }),
  emit: (e) => events.push(e),
  stateDir: process.env.GC_LIVE_STATE,
});
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch (_e) { return; }
  try {
    if (m.cmd === 'apply') {
      if (m.uplink !== undefined) uplink = { applied: m.uplink ? { ...m.uplink, iface: process.env.GC_LIVE_IFACE } : null, failover: !!m.failover };
      await mgr.apply(m.house);
      out({ id: m.id, ok: true });
    } else if (m.cmd === 'uplink') {
      uplink = { ...uplink, failover: !!m.failover };
      out({ id: m.id, ok: true });
    } else if (m.cmd === 'tick') {
      await mgr.tick();
      out({ id: m.id, ok: true });
    } else if (m.cmd === 'telemetry') {
      out({ id: m.id, ok: true, telemetry: mgr.telemetry(), events: events.slice() });
    } else if (m.cmd === 'stop') {
      await mgr.stop();
      out({ id: m.id, ok: true });
    }
  } catch (err) {
    out({ id: m.id, ok: false, error: err.message });
  }
});
// Takt wie im Gateway (alle 5 s) läuft über mgr.loop; dazu ein schneller Takt für den Test
if (process.env.GC_LIVE_FAST_TICK) setInterval(() => { mgr.tick().catch(() => {}); }, Number(process.env.GC_LIVE_FAST_TICK)).unref();
out({ ready: true });
