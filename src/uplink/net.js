'use strict';

// Notleitung: reine Bausteine ohne Seiteneffekte – IPv4-Rechnung und die Argumentlisten für `ip`
// und `iptables` (docs/uplink-failover.md „Routing-Regeln“). Jede Adresse und jeder
// Schnittstellenname wird vor dem Einbau geprüft; nichts geht durch eine Shell.
//
//   Tabelle  GC_UPLINK_TABLE (Standard 7302): Netz des Ersatzrouters + Default-Route über ihn,
//            immer mit der eigenen zweiten Adresse als Quelle
//   Regeln   Priorität P   (Standard 7300): from <LAN-Adresse> to <Ziel> lookup main
//                           – die Prüfung des Festnetz-Wegs bleibt im Notbetrieb auf dem Festnetz
//            Priorität P+1 (7301): to <Server/WireGuard-Endpunkt> lookup <Tabelle> – nur im Notbetrieb
//            Priorität P+2 (7302): from <eigene zweite Adresse> lookup <Tabelle> – Testläufe, immer
//   Zähler   Ketten GC_UPLINK_IN / GC_UPLINK_OUT (filter), angesprungen für -d/-s <eigene zweite Adresse>

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
const CHAIN_IN = 'GC_UPLINK_IN';
const CHAIN_OUT = 'GC_UPLINK_OUT';

function envInt(name, dflt, min, max) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
}
const TABLE = envInt('GC_UPLINK_TABLE', 7302, 1, 2 ** 31 - 1);
const RULE_PRIO = envInt('GC_UPLINK_RULE_PRIO', 7300, 1, 32000);
const PRIO_LAN = RULE_PRIO;
const PRIO_TO = RULE_PRIO + 1;
const PRIO_FROM = RULE_PRIO + 2;

function parseIpv4(ip) {
  const m = IPV4.exec(typeof ip === 'string' ? ip : '');
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}
function assertIpv4(ip) { if (!parseIpv4(ip)) throw new Error(`bad IPv4: ${ip}`); return ip; }
function assertPrefix(p) { if (!Number.isInteger(p) || p < 1 || p > 32) throw new Error(`bad prefix: ${p}`); return p; }
function assertIface(n) { if (!IFACE_RE.test(n || '')) throw new Error(`bad iface: ${n}`); return n; }
function ipToInt(ip) { return assertIpv4(ip).split('.').reduce((a, o) => ((a << 8) + Number(o)) >>> 0, 0); }
function intToIp(n) { return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.'); }
function maskOf(prefix) { return prefix === 0 ? 0 : (~(0xffffffff >>> prefix)) >>> 0; }
function sameNet(a, b, prefix) { const m = maskOf(prefix); return ((ipToInt(a) & m) >>> 0) === ((ipToInt(b) & m) >>> 0); }
function networkOf(ip, prefix) { return intToIp((ipToInt(ip) & maskOf(prefix)) >>> 0); }

// ─── ip ───────────────────────────────────────────────────────────────

function addrAddArgs(address, prefix, iface) { return ['-4', 'addr', 'add', `${assertIpv4(address)}/${assertPrefix(prefix)}`, 'dev', assertIface(iface)]; }
function addrDelArgs(address, prefix, iface) { return ['-4', 'addr', 'del', `${assertIpv4(address)}/${assertPrefix(prefix)}`, 'dev', assertIface(iface)]; }
function addrShowArgs(iface) { return ['-4', '-o', 'addr', 'show', 'dev', assertIface(iface)]; }

/** Routen der eigenen Tabelle: das Netz des Ersatzrouters und die Default-Route über ihn. */
function tableRoutes({ router, address, prefix, iface }) {
  const net = networkOf(router, prefix);
  return [
    ['-4', 'route', 'replace', `${net}/${assertPrefix(prefix)}`, 'dev', assertIface(iface), 'src', assertIpv4(address), 'table', String(TABLE)],
    ['-4', 'route', 'replace', 'default', 'via', assertIpv4(router), 'dev', assertIface(iface), 'src', assertIpv4(address), 'table', String(TABLE)],
  ];
}
function flushTableArgs() { return ['-4', 'route', 'flush', 'table', String(TABLE)]; }

function ruleFromArgs(verb, address) { return ['-4', 'rule', verb, 'from', `${assertIpv4(address)}/32`, 'lookup', String(TABLE), 'priority', String(PRIO_FROM)]; }
function ruleToArgs(verb, target) { return ['-4', 'rule', verb, 'to', `${assertIpv4(target)}/32`, 'lookup', String(TABLE), 'priority', String(PRIO_TO)]; }
function ruleLanArgs(verb, lanIp, target) { return ['-4', 'rule', verb, 'from', `${assertIpv4(lanIp)}/32`, 'to', `${assertIpv4(target)}/32`, 'lookup', 'main', 'priority', String(PRIO_LAN)]; }
/** Alle Regeln einer unserer Prioritäten löschen (eine pro Aufruf; wiederholen bis zum Fehler). */
function ruleDelPrioArgs(prio) { return ['-4', 'rule', 'del', 'priority', String(prio)]; }
function ruleListArgs() { return ['-4', 'rule', 'show']; }

/** `ip -4 rule show` → [{ prio, text }] nur unserer Prioritäten. */
function ourRules(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d+):\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const prio = Number(m[1]);
    if (prio === PRIO_LAN || prio === PRIO_TO || prio === PRIO_FROM) out.push({ prio, text: m[2].trim() });
  }
  return out;
}

/** `ip -4 -o addr show dev X` enthält die Adresse? */
function hasAddress(text, address) {
  const want = `${assertIpv4(address)}/`;
  return String(text || '').split(/\s+/).some((w) => w.startsWith(want));
}

// ─── iptables (Zähler, Sperre bei aufgebrauchtem Limit) ─────────────────────

function chainArgs(verb, chain) { return ['-w', verb, chain]; }
function jumpArgs(verb, dir, address) {
  return dir === 'in'
    ? ['-w', verb, 'INPUT', ...(verb === '-I' ? ['1'] : []), '-d', `${assertIpv4(address)}/32`, '-j', CHAIN_IN]
    : ['-w', verb, 'OUTPUT', ...(verb === '-I' ? ['1'] : []), '-s', `${assertIpv4(address)}/32`, '-j', CHAIN_OUT];
}
function returnRuleArgs(chain) { return ['-w', '-A', chain, '-j', 'RETURN']; }
/** Limit aufgebraucht: WireGuard über die Ersatzleitung anhalten (Heartbeat und Alarme laufen per HTTPS weiter). */
function wgDropArgs(endpointIp, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port: ${port}`);
  return ['-w', '-I', CHAIN_OUT, '1', '-d', `${assertIpv4(endpointIp)}/32`, '-p', 'udp', '--dport', String(port), '-j', 'DROP'];
}
function listChainArgs(chain) { return ['-w', '-n', '-v', '-x', '-L', chain]; }

/** Bytes der RETURN-Zeile aus `iptables -nvxL <Kette>` (die Kette zählt jedes Paket genau einmal). */
function parseChainBytes(text) {
  for (const line of String(text || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 3 && /^\d+$/.test(cols[0]) && /^\d+$/.test(cols[1]) && cols[2] === 'RETURN') return Number(cols[1]);
  }
  return null;
}
/** Bytes aller DROP-Zeilen (gesperrter Verkehr zählt nicht als verbraucht). */
function parseChainDropBytes(text) {
  let n = 0;
  for (const line of String(text || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 3 && /^\d+$/.test(cols[1]) && cols[2] === 'DROP') n += Number(cols[1]);
  }
  return n;
}

/** "host:port" / "[v6]:port" aus WG_ENDPOINT → { host, port } oder null. */
function splitEndpoint(ep) {
  const s = String(ep || '').trim();
  const v6 = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s);
  if (v6) return { host: v6[1], port: Number(v6[2]) };
  const m = /^([^:]+):(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { host: m[1], port } : null;
}

module.exports = {
  TABLE, PRIO_LAN, PRIO_TO, PRIO_FROM, CHAIN_IN, CHAIN_OUT,
  parseIpv4, assertIpv4, ipToInt, intToIp, maskOf, sameNet, networkOf,
  addrAddArgs, addrDelArgs, addrShowArgs, tableRoutes, flushTableArgs,
  ruleFromArgs, ruleToArgs, ruleLanArgs, ruleDelPrioArgs, ruleListArgs, ourRules, hasAddress,
  chainArgs, jumpArgs, returnRuleArgs, wgDropArgs, listChainArgs, parseChainBytes, parseChainDropBytes, splitEndpoint,
};
