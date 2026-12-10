'use strict';

// DHCP-Rolle: Wächter gegen einen zweiten DHCP-Server im Heimnetz (docs/dhcp.md „Schutz vor einem
// fremden DHCP-Server“). Läuft im Dienst dhcp vor JEDEM Start von Kea und danach regelmäßig.
//
//   1. Port 68 belegt (DHCP-Client auf diesem Rechner)? Dann nicht prüfbar → Kea startet nicht.
//   2. UDP 0.0.0.0:68 binden, ein DHCPDISCOVER mit Broadcast-Bit (jeder Server, der Adressen
//      vergibt, antwortet mit OFFER an alle) und ein DHCPINFORM an die Broadcast-Adresse des Netzes.
//      Nach `roundGapMs` noch ein DISCOVER (ein Router verwirft gern das erste).
//   3. `waitMs` auf Antworten warten. Antworten des eigenen Kea (Server-Kennung = eigene Adresse)
//      zählen nicht. Es folgt nie ein REQUEST – es entsteht keine Lease.
//
// check(...) → { ok: true, servers: [{ ip, router }], count }   geprüft (servers leer = kein fremder)
//            | { ok: false, reason: 'client_port_busy'|'no_bind_permission'|'no_broadcast'|'send_failed'|'error' }

const { buildDiscover, buildInform, parseReply } = require('../platform/dhcpWire');

const WAIT_MS = 4000;
const ROUND_GAP_MS = 1500;

function bindUdp(sock, port) {
  return new Promise((resolve) => {
    const onErr = (err) => { sock.removeListener('listening', onOk); resolve({ ok: false, code: err && err.code }); };
    const onOk = () => { sock.removeListener('error', onErr); resolve({ ok: true }); };
    sock.once('error', onErr);
    sock.once('listening', onOk);
    try { sock.bind({ port, address: '0.0.0.0', exclusive: true }); } catch (err) { sock.removeListener('error', onErr); sock.removeListener('listening', onOk); resolve({ ok: false, code: err && err.code }); }
  });
}

function send(sock, pkt, addr) {
  return new Promise((resolve) => {
    try { sock.send(pkt, 67, addr, (err) => resolve(!err)); } catch (_e) { resolve(false); }
  });
}

function close(sock) { return new Promise((r) => { try { sock.close(() => r()); } catch (_e) { r(); } }); }

/**
 * udpSocket() → dgram udp4; portBound(68) → bool; net = { lanIp, mac, bcast }; router = Heimrouter (nur
 * zum Kennzeichnen); sleep(ms).
 */
async function check({ udpSocket, portBound, net, router = null, waitMs = WAIT_MS, roundGapMs = ROUND_GAP_MS, rand = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!net || !net.lanIp || !net.mac || !net.bcast) return { ok: false, reason: 'no_lan' };
  if (portBound(68)) return { ok: false, reason: 'client_port_busy' };
  const s = udpSocket();
  s.on('error', () => {});
  const replies = [];
  s.on('message', (msg, rinfo) => {
    const r = parseReply(msg);
    if (r && replies.length < 64) replies.push({ ...r, from: rinfo && rinfo.address });
  });
  try {
    const b = await bindUdp(s, 68);
    if (!b.ok) {
      if (b.code === 'EADDRINUSE') return { ok: false, reason: 'client_port_busy' };
      return { ok: false, reason: b.code === 'EACCES' || b.code === 'EPERM' ? 'no_bind_permission' : 'error' };
    }
    try { s.setBroadcast(true); } catch (_e) { return { ok: false, reason: 'no_broadcast' }; }
    const xid = () => Math.floor(rand() * 0xffffffff) >>> 0;
    const a = await send(s, buildDiscover({ xid: xid(), mac: net.mac }), '255.255.255.255');
    const b2 = await send(s, buildInform({ xid: xid(), ciaddr: net.lanIp, mac: net.mac }), net.bcast);
    if (!a && !b2) return { ok: false, reason: 'send_failed' };
    await sleep(roundGapMs);
    await send(s, buildDiscover({ xid: xid(), mac: net.mac }), '255.255.255.255');
    await sleep(Math.max(0, waitMs - roundGapMs));
  } finally {
    await close(s);
  }
  const seen = new Map();
  for (const r of replies) {
    const id = r.serverId || r.from;
    if (!id || id === net.lanIp || seen.has(id)) continue;
    seen.set(id, { ip: id, router: !!router && id === router });
  }
  const servers = [...seen.values()].sort((x, y) => Number(y.router) - Number(x.router)).slice(0, 4);
  return { ok: true, servers, count: seen.size };
}

module.exports = { check, WAIT_MS, ROUND_GAP_MS };
