'use strict';

// Selbsttest: DHCP-Pakete für den vorsichtigen Hinweis „Wer vergibt heute Adressen?“
// (docs/platform-check.md „Fremder DHCP-Server“). Nur DHCPINFORM (RFC 2131 §3.4, §4.3.5):
// Das Gateway hat seine Adresse schon und fragt nur nach Einstellungen – ein DHCP-Server
// antwortet mit DHCPACK, vergibt dabei aber KEINE Adresse und legt keine Lease an. Dasselbe
// Verfahren nutzt die Erkennung fremder DHCP-Server von Windows Server.
//
//   buildInform({ xid, ciaddr, mac })  → Buffer (300 Byte)
//   buildDiscover({ xid, mac })        → Buffer (300 Byte) – nur der Wächter gegen fremde DHCP-Server
//                                        der DHCP-Rolle (src/dhcp/guard.js): ein DISCOVER mit
//                                        Broadcast-Bit; es folgt nie ein REQUEST, also keine Lease
//   parseReply(buf)                    → { xid, type, serverId } | null (nur Antworten eines Servers)

const MAGIC = 0x63825363;
const TYPES = { 1: 'discover', 2: 'offer', 3: 'request', 4: 'decline', 5: 'ack', 6: 'nak', 7: 'release', 8: 'inform' };

function ipv4Bytes(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) throw new Error(`bad IPv4: ${ip}`);
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) throw new Error(`bad IPv4: ${ip}`);
  return o;
}

function macBytes(mac) {
  const m = /^([0-9a-f]{2}):([0-9a-f]{2}):([0-9a-f]{2}):([0-9a-f]{2}):([0-9a-f]{2}):([0-9a-f]{2})$/i.exec(String(mac || '').trim());
  if (!m) throw new Error(`bad MAC: ${mac}`);
  return m.slice(1).map((x) => parseInt(x, 16));
}

function buildInform({ xid, ciaddr, mac }) {
  if (!Number.isInteger(xid) || xid < 0 || xid > 0xffffffff) throw new Error('bad xid');
  const b = Buffer.alloc(300);
  b[0] = 1;            // BOOTREQUEST
  b[1] = 1;            // Ethernet
  b[2] = 6;            // MAC-Länge
  b.writeUInt32BE(xid >>> 0, 4);
  // secs 0, flags 0 (kein Broadcast-Bit: die Antwort geht per Unicast an ciaddr)
  Buffer.from(ipv4Bytes(ciaddr)).copy(b, 12);
  Buffer.from(macBytes(mac)).copy(b, 28);
  b.writeUInt32BE(MAGIC, 236);
  let o = 240;
  b[o++] = 53; b[o++] = 1; b[o++] = 8;                         // DHCPINFORM
  b[o++] = 55; b[o++] = 3; b[o++] = 1; b[o++] = 3; b[o++] = 54; // Maske, Router, Server-Kennung
  b[o] = 255;
  return b;
}

/**
 * DHCPDISCOVER (RFC 2131 §4.4.1) mit gesetztem Broadcast-Bit: jeder DHCP-Server, der Adressen
 * vergibt, antwortet mit einem OFFER an 255.255.255.255:68. Das Gateway schickt danach nie ein
 * REQUEST – es entsteht keine Lease. So erkennt der Wächter auch Server, die auf INFORM schweigen.
 */
function buildDiscover({ xid, mac }) {
  if (!Number.isInteger(xid) || xid < 0 || xid > 0xffffffff) throw new Error('bad xid');
  const b = Buffer.alloc(300);
  b[0] = 1;            // BOOTREQUEST
  b[1] = 1;            // Ethernet
  b[2] = 6;            // MAC-Länge
  b.writeUInt32BE(xid >>> 0, 4);
  b.writeUInt16BE(0x8000, 10);                                 // Broadcast-Bit: Antwort an alle
  Buffer.from(macBytes(mac)).copy(b, 28);
  b.writeUInt32BE(MAGIC, 236);
  let o = 240;
  b[o++] = 53; b[o++] = 1; b[o++] = 1;                         // DHCPDISCOVER
  b[o++] = 55; b[o++] = 3; b[o++] = 1; b[o++] = 3; b[o++] = 54; // Maske, Router, Server-Kennung
  b[o] = 255;
  return b;
}

function parseOptions(buf, start) {
  const opts = new Map();
  let i = start;
  while (i < buf.length) {
    const code = buf[i];
    if (code === 0) { i += 1; continue; }
    if (code === 255) break;
    if (i + 1 >= buf.length) break;
    const len = buf[i + 1];
    if (i + 2 + len > buf.length) break;
    if (!opts.has(code)) opts.set(code, buf.subarray(i + 2, i + 2 + len));
    i += 2 + len;
  }
  return opts;
}

/** Antwort eines DHCP-Servers (OFFER, ACK, NAK) → { xid, type, serverId }; alles andere → null. */
function parseReply(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 241) return null;
  if (buf[0] !== 2) return null;                          // BOOTREPLY
  if (buf.readUInt32BE(236) !== MAGIC) return null;
  const opts = parseOptions(buf, 240);
  const t = opts.get(53);
  if (!t || t.length !== 1) return null;
  const type = TYPES[t[0]] || null;
  if (type !== 'offer' && type !== 'ack' && type !== 'nak') return null;
  const sid = opts.get(54);
  const serverId = sid && sid.length === 4 ? Array.from(sid).join('.') : null;
  return { xid: buf.readUInt32BE(4), type, serverId };
}

module.exports = { buildInform, buildDiscover, parseReply, parseOptions, MAGIC };
