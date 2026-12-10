'use strict';

// Selbsttest: „Hat dieses Gateway eine feste Adresse im Heimnetz?“ (docs/platform-check.md,
// docs/dhcp.md „Feste Adresse“). Ein Gateway, das die Adressen im Heimnetz vergibt, darf seine
// EIGENE Adresse nicht per DHCP beziehen – sonst fragt es nach einem Neustart den Heimrouter (dessen
// DHCP dann aus ist) oder sich selbst. Diese Probe liest nur:
//
//   1. Flags der Adresse im Kernel (`ip -4 -o addr show dev <if>`): `dynamic` bzw. eine endliche
//      Gültigkeit (`valid_lft 85000sec`) setzen die DHCP-Clients von NetworkManager, systemd-networkd
//      und dhcpcd – eine feste Adresse steht auf `forever`.
//   2. UDP-Port 68 (/proc/net/udp): hält ihn ein Programm dauerhaft, läuft ein DHCP-Client auf
//      diesem Rechner (Synology DSM, Pi, Linux). Zweimal im Abstand von 5 s gelesen, damit der
//      kurze Wächter des Dienstes dhcp nicht mitzählt.
//   3. Nur nativ (Proxmox-LXC ohne Docker; im Container sieht das Gateway die Dateien des Hosts nicht):
//      /etc/network/interfaces(.d), systemd-networkd, NetworkManager-Keyfiles, dhcpcd.conf.
//
// Ergebnis: { ok, reason, mode: 'static'|'dhcp'|'dhcp_client'|'unknown', evidence: [...], hints }
//   static       feste Adresse (ok)
//   dhcp         die Adresse der Heimnetz-Schnittstelle stammt aus DHCP (sicher)
//   dhcp_client  Adresse sieht fest aus, aber ein DHCP-Client hält Port 68 (oft DSM; oder eine andere
//                Schnittstelle, z. B. WLAN) – gilt nicht als fest, außer der Admin bestätigt es
// Nie eine Adresse im Ergebnis.

const fs = require('node:fs');
const path = require('node:path');

const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
const RECHECK_MS = 5000;
const MAX_FILE = 256 * 1024;
const MAX_FILES = 40;

/** Zeile der Adresse `lanIp` aus `ip -4 -o addr show dev <if>` → { dynamic, lifetime: 'forever'|Sekunden|null } | null */
function addrFlags(text, lanIp) {
  for (const line of String(text || '').split('\n')) {
    const m = /\binet\s+(\d{1,3}(?:\.\d{1,3}){3})\/\d{1,2}\b/.exec(line);
    if (!m || m[1] !== lanIp) continue;
    const lft = /valid_lft\s+(forever|\d+)(?:sec)?/.exec(line);
    return {
      dynamic: /\bdynamic\b/.test(line),
      lifetime: lft ? (lft[1] === 'forever' ? 'forever' : Number(lft[1])) : null,
    };
  }
  return null;
}

function readSmall(file, read) {
  try {
    const t = read(file);
    return typeof t === 'string' && t.length <= MAX_FILE ? t : null;
  } catch (_e) { return null; }
}

function listDir(dir, list) {
  try { return list(dir).filter((f) => /^[\w.@:+-]{1,100}$/.test(f)).slice(0, MAX_FILES).map((f) => path.join(dir, f)); } catch (_e) { return []; }
}

/** /etc/network/interfaces: `iface <if> inet dhcp|static|manual` */
function ifupdown(text, iface) {
  // zeilenweise Wörter vergleichen – keine aus dem Namen gebaute RegExp
  for (const line of String(text || '').split('\n')) {
    const w = line.trim().split(/\s+/);
    if (w[0] !== 'iface' || w[1] !== iface || w[2] !== 'inet') continue;
    if (w[3] === 'dhcp') return 'dhcp';
    if (w[3] === 'static') return 'static';
    return null;
  }
  return null;
}

/** systemd-networkd: [Match] Name=<if> und DHCP=yes|ipv4 bzw. Address= */
function networkd(text, iface) {
  const t = String(text || '');
  const names = /^\s*Name\s*=\s*(.+)$/m.exec(t);
  if (!names || !names[1].split(/\s+/).includes(iface)) return null;
  const dhcp = /^\s*DHCP\s*=\s*(\w+)/m.exec(t);
  if (dhcp && /^(yes|true|ipv4|both)$/i.test(dhcp[1])) return 'dhcp';
  if (/^\s*Address\s*=/m.test(t)) return 'static';
  return null;
}

/** NetworkManager-Keyfile: interface-name=<if> und [ipv4] method=auto|manual */
function nmKeyfile(text, iface) {
  const t = String(text || '');
  const name = /^\s*interface-name\s*=\s*(\S+)/m.exec(t);
  if (!name || name[1] !== iface) return null;
  const at = t.indexOf('[ipv4]');
  if (at < 0) return null;
  const rest = t.slice(at + 6);
  const end = rest.indexOf('\n[');
  const method = /^\s*method\s*=\s*(\w+)/m.exec(end < 0 ? rest : rest.slice(0, end));
  if (!method) return null;
  if (method[1] === 'auto') return 'dhcp';
  if (method[1] === 'manual') return 'static';
  return null;
}

/** dhcpcd.conf: `interface <if>` mit `static ip_address=` → fest (sonst DHCP, wenn dhcpcd läuft) */
function dhcpcd(text, iface) {
  const blocks = String(text || '').split(/^\s*interface\s+/m).slice(1);
  for (const b of blocks) {
    const name = b.split(/\s/)[0];
    if (name === iface && /^\s*static\s+ip_address\s*=/m.test(b)) return 'static';
  }
  return null;
}

/** Nur nativ: was die Netzwerk-Konfiguration des Rechners für `iface` sagt → 'dhcp' | 'static' | null */
function configMode(iface, { read = (f) => fs.readFileSync(f, 'utf8'), list = (d) => fs.readdirSync(d) } = {}) {
  if (!IFACE_RE.test(iface || '')) return null;
  const votes = [];
  for (const f of ['/etc/network/interfaces', ...listDir('/etc/network/interfaces.d', list)]) votes.push(ifupdown(readSmall(f, read), iface));
  for (const f of listDir('/etc/systemd/network', list).filter((x) => x.endsWith('.network'))) votes.push(networkd(readSmall(f, read), iface));
  for (const f of listDir('/etc/NetworkManager/system-connections', list)) votes.push(nmKeyfile(readSmall(f, read), iface));
  votes.push(dhcpcd(readSmall('/etc/dhcpcd.conf', read), iface));
  if (votes.includes('dhcp')) return 'dhcp';
  if (votes.includes('static')) return 'static';
  return null;
}

/**
 * Die Probe. exec(bin, args) → { ok, stdout }; sys.udpPortBound(port); sleep(ms); runtime 'native'|'container'|null.
 * ownGuard() → true, solange der Dienst dhcp gerade selbst Port 68 hält (dann nur einmal lesen ist zu wenig).
 */
async function addressMode({ exec, sys, lan, runtime = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), files = undefined, recheckMs = RECHECK_MS }) {
  const out = (o) => ({ mode: 'unknown', evidence: [], hints: [], ...o });
  if (!lan || !IFACE_RE.test(lan.iface || '') || !lan.lanIp) return out({ ok: null, reason: 'no_lan' });
  const evidence = [];
  const r = await exec('ip', ['-4', '-o', 'addr', 'show', 'dev', lan.iface]);
  const flags = r && r.ok ? addrFlags(r.stdout, lan.lanIp) : null;
  if (flags && (flags.dynamic || typeof flags.lifetime === 'number')) evidence.push(flags.dynamic ? 'dynamic_flag' : 'lease_lifetime');
  else if (flags && flags.lifetime === 'forever') evidence.push('permanent');
  let cfg = null;
  if (runtime === 'native') {
    cfg = configMode(lan.iface, files);
    if (cfg) evidence.push(cfg === 'dhcp' ? 'config_dhcp' : 'config_static');
  }
  let port = sys.udpPortBound(68);
  if (port) {
    await sleep(recheckMs);
    port = sys.udpPortBound(68);
  }
  if (port) evidence.push('client_port');
  const hints = [];
  if (!flags) hints.push('flags_unknown');
  if (evidence.includes('dynamic_flag') || evidence.includes('lease_lifetime') || cfg === 'dhcp') {
    return { ok: false, reason: 'dhcp', mode: 'dhcp', evidence, hints };
  }
  if (port) return { ok: false, reason: 'dhcp_client', mode: 'dhcp_client', evidence, hints };
  return { ok: true, reason: null, mode: 'static', evidence, hints };
}

module.exports = { addressMode, addrFlags, configMode, ifupdown, networkd, nmKeyfile, dhcpcd, RECHECK_MS };
