'use strict';

// Notleitung: Selbsttest der Plattform (Fähigkeit `failover-uplink`, docs/uplink-failover.md
// „Selbsttest“). Das Gateway meldet die Fähigkeit nur, wenn dieser Test auf seiner Plattform
// zeigt, dass es geht; sonst steht der Grund in telemetry.platformCheck.failoverUplink.reason.
//
// Geprüft wird ohne Wirkung auf das Netz: eine Prüfregel und eine Prüfroute in der eigenen
// Tabelle, beide sofort wieder gelöscht (Adressen aus dem Dokumentationsbereich, die nie
// verwendet werden), dazu die Schnittstelle des Heimnetzes und die Zähler (iptables).
//
//   reason:  null | 'no_ip_tool' | 'no_permission' | 'no_policy_routing' | 'no_lan' | 'no_tunnel'
//   counter: 'iptables' | 'wireguard' (Rückfall ohne iptables: nur der Tunnel wird gezählt)

const { TABLE, PRIO_FROM } = require('./net');

const PROBE_SRC = '192.0.2.254/32';      // RFC 5737, nie in Gebrauch
const PROBE_DST = '198.51.100.254/32';   // RFC 5737, nie in Gebrauch
const PROBE_PRIO = String(PRIO_FROM + 90);

function classify(err) {
  const s = String(err || '');
  if (/ENOENT|not found/i.test(s)) return 'no_ip_tool';
  if (/Operation not permitted|EPERM|RTNETLINK answers: Permission denied/i.test(s)) return 'no_permission';
  if (/not supported|Address family not supported|Invalid argument/i.test(s)) return 'no_policy_routing';
  return 'no_policy_routing';
}

/**
 * io.exec(bin, args) → { ok, stdout, stderr, code }; lan: { iface } | null; wgUp: bool
 * → { ok, reason, counter, detail }
 */
async function selfTest({ io, lan, wgUp = true }) {
  if (!lan || !lan.iface) return { ok: false, reason: 'no_lan', counter: null, detail: null };
  if (!wgUp) return { ok: false, reason: 'no_tunnel', counter: null, detail: null };
  const [ruleDel, routeDel] = leftovers().map((x) => x[1]);
  // Prüfregel und Prüfroute werden in jedem Fall wieder gelöscht – auch wenn ein Schritt wirft
  // (src/platform/guard.js gilt für die weiteren Proben; dieser Test ist der aus Schritt 1)
  let rule = null;
  let route = null;
  try {
    rule = await io.exec('ip', ['-4', 'rule', 'add', 'from', PROBE_SRC, 'lookup', String(TABLE), 'priority', PROBE_PRIO]);
    if (!rule.ok) return { ok: false, reason: classify(rule.stderr || rule.code), counter: null, detail: String(rule.stderr || '').slice(0, 120) || null };
    route = await io.exec('ip', ['-4', 'route', 'add', 'unreachable', PROBE_DST, 'table', String(TABLE)]);
    if (!route.ok && !/File exists/i.test(route.stderr || '')) return { ok: false, reason: classify(route.stderr || route.code), counter: null, detail: String(route.stderr || '').slice(0, 120) || null };
  } finally {
    if (route && route.ok) await io.exec('ip', routeDel).catch(() => {});
    if (rule && rule.ok) await io.exec('ip', ruleDel).catch(() => {});
  }
  const ipt = await io.exec('iptables', ['-w', '-n', '-L', 'OUTPUT']);
  return { ok: true, reason: null, counter: ipt.ok ? 'iptables' : 'wireguard', detail: null };
}

/** Rückbau der Prüfregel und Prüfroute – auch für Reste nach einem Absturz (src/platform/selftest.js). */
function leftovers() {
  return [
    ['ip', ['-4', 'rule', 'del', 'from', PROBE_SRC, 'lookup', String(TABLE), 'priority', PROBE_PRIO]],
    ['ip', ['-4', 'route', 'del', 'unreachable', PROBE_DST, 'table', String(TABLE)]],
  ];
}

module.exports = { selfTest, classify, leftovers, PROBE_SRC, PROBE_DST };
