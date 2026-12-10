'use strict';

// Selbsttest: was die Proben vom System lesen (docs/platform-check.md). Alles hier liest nur –
// keine Datei wird geschrieben, kein sysctl gesetzt. Die Proben bekommen diese Funktionen
// übergeben (Tests bauen sie nach).
//
//   caps()               Rechte des Prozesses aus /proc/self/status (CapEff)
//   readText(file)       Inhalt einer festen Datei oder null
//   writable(file)       ließe sich die Datei schreiben? (access W_OK, ohne zu schreiben)
//   udpPortBound(port)   lauscht schon ein UDP-Socket auf diesem Port? (/proc/net/udp, udp6)
//   macOf(iface)         MAC der Schnittstelle (/sys/class/net/<if>/address)
//   arpMac(ip)           MAC eines Nachbarn aus /proc/net/arp
//   linkFlags(text)      Flags aus `ip -o link show dev X`
//   hostKind()           'lxc' | 'vm' | null – nur für Hinweise (Filter des Hypervisors)
//   udpSocket()          dgram-Socket (udp4)

const fs = require('node:fs');
const dgram = require('node:dgram');

const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
// Linux capability bits (include/uapi/linux/capability.h)
const CAP_NET_BIND_SERVICE = 10;
const CAP_NET_ADMIN = 12;
const CAP_NET_RAW = 13;

/** "CapEff:\t00000000a80435fb" → { netBindService, netAdmin, netRaw } | null */
function parseCaps(statusText) {
  const m = /^CapEff:\s*([0-9a-fA-F]{1,16})\s*$/m.exec(String(statusText || ''));
  if (!m) return null;
  const v = BigInt('0x' + m[1]);
  const has = (bit) => ((v >> BigInt(bit)) & 1n) === 1n;
  return { netBindService: has(CAP_NET_BIND_SERVICE), netAdmin: has(CAP_NET_ADMIN), netRaw: has(CAP_NET_RAW) };
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_e) { return null; }
}

function writable(file) {
  try { fs.accessSync(file, fs.constants.W_OK); return true; } catch (_e) { return false; }
}

/** Zeilen von /proc/net/udp(6) → lauscht ein Socket auf `port` (lokale Adresse egal)? */
function portInTable(text, port) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const line of String(text || '').split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 2) continue;
    const local = cols[1];
    const i = local.lastIndexOf(':');
    if (i > 0 && local.slice(i + 1).toUpperCase() === hex) return true;
  }
  return false;
}

function udpPortBound(port) {
  return portInTable(readText('/proc/net/udp'), port) || portInTable(readText('/proc/net/udp6'), port);
}

function macOf(iface) {
  if (!IFACE_RE.test(iface || '')) return null;
  const v = (readText(`/sys/class/net/${iface}/address`) || '').trim().toLowerCase();
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(v) && v !== '00:00:00:00:00:00' ? v : null;
}

/** /proc/net/arp → MAC zu `ip` (nur vollständige Einträge) */
function arpMacIn(text, ip) {
  for (const line of String(text || '').split('\n').slice(1)) {
    const c = line.trim().split(/\s+/);
    if (c.length >= 4 && c[0] === ip && c[2] !== '0x0' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(c[3]) && c[3] !== '00:00:00:00:00:00') return c[3].toLowerCase();
  }
  return null;
}
function arpMac(ip) { return arpMacIn(readText('/proc/net/arp'), ip); }

/** "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 …" → ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'] */
function linkFlags(text) {
  const m = /<([A-Z0-9_,-]*)>/.exec(String(text || ''));
  return m ? m[1].split(',').filter(Boolean) : [];
}

function hostKind() {
  const c = (readText('/run/systemd/container') || '').trim();
  if (c === 'lxc' || c === 'lxc-libvirt') return 'lxc';
  const env = readText('/proc/1/environ');
  if (env && /(^|\0)container=lxc(\0|$)/.test(env)) return 'lxc';
  const vendor = ((readText('/sys/class/dmi/id/sys_vendor') || '') + ' ' + (readText('/sys/class/dmi/id/product_name') || '')).toLowerCase();
  if (/qemu|kvm|vmware|virtualbox|microsoft corporation|xen|bochs|proxmox/.test(vendor)) return 'vm';
  return null;
}

function caps() { return parseCaps(readText('/proc/self/status')); }

function udpSocket() { return dgram.createSocket({ type: 'udp4', reuseAddr: false }); }

module.exports = {
  parseCaps, caps, readText, writable, portInTable, udpPortBound, macOf, arpMacIn, arpMac, linkFlags, hostKind, udpSocket,
  CAP_NET_BIND_SERVICE, CAP_NET_ADMIN, CAP_NET_RAW,
};
