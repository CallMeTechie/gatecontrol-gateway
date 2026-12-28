'use strict';

// Haus-Failover: reine Bausteine ohne Seiteneffekte – Argumentlisten für `ip`, `iptables`, `conntrack` und die
// Dateien für keepalived (docs/house-failover.md „VRRP“ und „Routing-Regeln“). Jede Adresse und jeder
// Schnittstellenname wird vor dem Einbau geprüft; nichts geht durch eine Shell.
//
//   Tabelle  GC_HOUSE_TABLE (Standard 7310): Netz des Ersatzrouters + Default-Route über ihn (nur im Notbetrieb)
//   Regeln   Priorität P   (Standard 7308): from <Gerät> iif <LAN> lookup main suppress_prefixlength 0
//                          – Ziele mit eigener Route (Heimnetz, Tunnel, Docker) bleiben, wo sie sind
//            Priorität P+1 (7309): from <Gerät> iif <LAN> lookup <Tabelle> – alles andere über LTE
//   filter   GC_HOUSE_FWD (aus FORWARD): nur Verkehr der ausgewählten Geräte, LAN → LAN; normal ACCEPT,
//            im Notbetrieb über GC_HOUSE_LTE (Sperre bei aufgebrauchtem Topf, Drosselung, Zähler je Gerät)
//            GC_HOUSE_OUT (aus OUTPUT): keine ICMP-Redirects ins Heimnetz (Geräte sollen die Router-Adresse behalten)
//   nat      GC_HOUSE_NAT (aus POSTROUTING): MASQUERADE der Geräte, nur im Notbetrieb

const { parseIpv4, assertIpv4, networkOf } = require('../uplink/net');

const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,15}$/;
const AUTH_RE = /^[A-Za-z0-9]{8}$/;
const CHAIN_FWD = 'GC_HOUSE_FWD';
const CHAIN_LTE = 'GC_HOUSE_LTE';
const CHAIN_OUT = 'GC_HOUSE_OUT';
const CHAIN_NAT = 'GC_HOUSE_NAT';
const INSTANCE = 'GC_HOUSE';
const INSTANCE_B = 'GC_HOUSE_B';
const HASH_UP = 'gc_house_up';
const HASH_DOWN = 'gc_house_dn';

function envInt(name, dflt, min, max) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
}
const TABLE = envInt('GC_HOUSE_TABLE', 7310, 1, 2 ** 31 - 1);
const RULE_PRIO = envInt('GC_HOUSE_RULE_PRIO', 7308, 1, 32000);
const PRIO_MAIN = RULE_PRIO;
const PRIO_HOUSE = RULE_PRIO + 1;

function assertIface(n) { if (!IFACE_RE.test(n || '')) throw new Error(`bad iface: ${n}`); return n; }
function assertPrefix(p) { if (!Number.isInteger(p) || p < 1 || p > 32) throw new Error(`bad prefix: ${p}`); return p; }
function assertAuth(a) { if (!AUTH_RE.test(a || '')) throw new Error('bad auth'); return a; }
function assertInt(n, min, max, what) { if (!Number.isInteger(n) || n < min || n > max) throw new Error(`bad ${what}: ${n}`); return n; }

// ─── ip: Policy-Routing (nur im Notbetrieb) ────────────────────────────

/** Routen der Tabelle „haus“: Netz des Ersatzrouters, Default über ihn (Quelle: zweite Adresse der Notleitung). */
function tableRoutes({ backupRouter, backupAddress, backupPrefix, iface }) {
  const net = networkOf(assertIpv4(backupRouter), assertPrefix(backupPrefix));
  return [
    ['-4', 'route', 'replace', `${net}/${backupPrefix}`, 'dev', assertIface(iface), 'src', assertIpv4(backupAddress), 'table', String(TABLE)],
    ['-4', 'route', 'replace', 'default', 'via', backupRouter, 'dev', iface, 'src', backupAddress, 'table', String(TABLE)],
  ];
}
function flushTableArgs() { return ['-4', 'route', 'flush', 'table', String(TABLE)]; }
function showTableArgs() { return ['-4', 'route', 'show', 'table', String(TABLE)]; }
/** `ip -4 route show table 7310` enthält die Default-Route? (Der Kernel löscht sie, wenn die Schnittstelle kurz weg war.) */
function hasDefault(text) { return String(text || '').split('\n').some((l) => /^default\s/.test(l.trim())); }
function ruleMainArgs(verb, device, iface) {
  return ['-4', 'rule', verb, 'from', `${assertIpv4(device)}/32`, 'iif', assertIface(iface), 'lookup', 'main', 'suppress_prefixlength', '0', 'priority', String(PRIO_MAIN)];
}
function ruleHouseArgs(verb, device, iface) {
  return ['-4', 'rule', verb, 'from', `${assertIpv4(device)}/32`, 'iif', assertIface(iface), 'lookup', String(TABLE), 'priority', String(PRIO_HOUSE)];
}
function ruleDelPrioArgs(prio) { return ['-4', 'rule', 'del', 'priority', String(prio)]; }

/** `ip -4 rule show` → Regeln unserer Prioritäten (zum Prüfen und für die Tests). */
function ourRules(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d+):\s+(.*)$/.exec(line.trim());
    if (m && (Number(m[1]) === PRIO_MAIN || Number(m[1]) === PRIO_HOUSE)) out.push({ prio: Number(m[1]), text: m[2].trim() });
  }
  return out;
}

// ─── iptables ──────────────────────────────────────────────────────────

const ipt = (...a) => ['-w', ...a];
function newChainArgs(chain, table = 'filter') { return ipt('-t', table, '-N', chain); }
function flushChainArgs(chain, table = 'filter') { return ipt('-t', table, '-F', chain); }
function delChainArgs(chain, table = 'filter') { return ipt('-t', table, '-X', chain); }
/** Sprung aus der eingebauten Kette (an Platz 1, damit eine Policy DROP – z. B. Docker – nicht vorher greift) */
const JUMPS = [
  { table: 'filter', from: 'FORWARD', chain: CHAIN_FWD },
  { table: 'filter', from: 'OUTPUT', chain: CHAIN_OUT },
  { table: 'nat', from: 'POSTROUTING', chain: CHAIN_NAT },
];
function jumpArgs(verb, j) { return ipt('-t', j.table, verb, j.from, ...(verb === '-I' ? ['1'] : []), '-j', j.chain); }

/** GC_HOUSE_OUT: ICMP-Redirects auf der LAN-Schnittstelle verwerfen. */
function outRules(iface) {
  return [ipt('-t', 'filter', '-A', CHAIN_OUT, '-o', assertIface(iface), '-p', 'icmp', '--icmp-type', 'redirect', '-j', 'DROP')];
}

/** GC_HOUSE_FWD je Weg: 'lan' → ACCEPT; 'lte' → über GC_HOUSE_LTE (beide Richtungen, die Antworten kommen über NAT zurück). */
function fwdRules(path, devices, iface) {
  assertIface(iface);
  const out = [];
  for (const d of devices) {
    assertIpv4(d);
    if (path === 'lte') {
      out.push(ipt('-t', 'filter', '-A', CHAIN_FWD, '-i', iface, '-o', iface, '-s', `${d}/32`, '-j', CHAIN_LTE));
      out.push(ipt('-t', 'filter', '-A', CHAIN_FWD, '-i', iface, '-o', iface, '-d', `${d}/32`, '-j', CHAIN_LTE));
    } else {
      out.push(ipt('-t', 'filter', '-A', CHAIN_FWD, '-i', iface, '-o', iface, '-s', `${d}/32`, '-j', 'ACCEPT'));
    }
  }
  return out;
}

/** kbit/s → hashlimit-Rate in Bytes („NNNkb/s“; iptables rechnet kb mit 1024). */
function rateOf(kbit) { return `${Math.max(1, Math.round((kbit * 1000) / 8 / 1024))}kb/s`; }

/**
 * GC_HOUSE_LTE: Sperre (Topf aufgebraucht), Drosselung je Gerät und Richtung (hashlimit), Zähler je Gerät
 * und Richtung (Regeln ohne Ziel), dann ACCEPT. Die Drosselung ist eine eigene Liste: fehlt xt_hashlimit,
 * läuft der Rest ohne sie (Hinweis no_throttle).
 */
function lteRules({ devices, exhausted }) {
  const out = [];
  if (exhausted) out.push(ipt('-t', 'filter', '-A', CHAIN_LTE, '-j', 'DROP'));
  for (const d of devices) {
    assertIpv4(d);
    out.push(ipt('-t', 'filter', '-A', CHAIN_LTE, '-s', `${d}/32`));
    out.push(ipt('-t', 'filter', '-A', CHAIN_LTE, '-d', `${d}/32`));
  }
  out.push(ipt('-t', 'filter', '-A', CHAIN_LTE, '-j', 'ACCEPT'));
  return out;
}
function throttleRules({ network, prefix, rateKbit }) {
  if (!rateKbit) return [];
  const net = `${assertIpv4(network)}/${assertPrefix(prefix)}`;
  const rate = rateOf(assertInt(rateKbit, 1, 1_000_000, 'rate'));
  return [
    ipt('-t', 'filter', '-I', CHAIN_LTE, '1', '-s', net, '-m', 'hashlimit', '--hashlimit-above', rate, '--hashlimit-mode', 'srcip', '--hashlimit-name', HASH_UP, '-j', 'DROP'),
    ipt('-t', 'filter', '-I', CHAIN_LTE, '1', '-d', net, '-m', 'hashlimit', '--hashlimit-above', rate, '--hashlimit-mode', 'dstip', '--hashlimit-name', HASH_DOWN, '-j', 'DROP'),
  ];
}

/** GC_HOUSE_NAT: MASQUERADE der Geräte nach außen (nie ins Heimnetz). */
function natRules({ devices, iface, network, prefix }) {
  const net = `${assertIpv4(network)}/${assertPrefix(prefix)}`;
  return devices.map((d) => ipt('-t', 'nat', '-A', CHAIN_NAT, '-s', `${assertIpv4(d)}/32`, '-o', assertIface(iface), '!', '-d', net, '-j', 'MASQUERADE'));
}

function listArgs(chain, table = 'filter') { return ipt('-t', table, '-n', '-v', '-x', '-L', chain); }

/**
 * `iptables -nvxL GC_HOUSE_LTE` → Bytes je Gerät: { '<ip>': bytes } aus den Zählregeln (Ziel leer), Summe in `total`.
 * Spalten: pkts bytes target prot opt in out source destination – bei Regeln ohne Ziel fehlt „target“.
 */
function parseLteBytes(text, devices) {
  const per = Object.fromEntries(devices.map((d) => [d, 0]));
  let total = 0;
  for (const line of String(text || '').split('\n')) {
    const c = line.trim().split(/\s+/);
    if (c.length < 8 || !/^\d+$/.test(c[0]) || !/^\d+$/.test(c[1])) continue;
    // ohne Ziel: c[2] ist das Protokoll (all/0); mit Ziel: c[2] = ACCEPT/DROP
    if (c[2] === 'ACCEPT' || c[2] === 'DROP' || c[2] === 'RETURN') continue;
    const src = c[c.length - 2].replace(/\/32$/, '');
    const dst = c[c.length - 1].replace(/\/32$/, '');
    const ip = per[src] !== undefined && src !== '0.0.0.0/0' ? src : (per[dst] !== undefined ? dst : null);
    if (!ip) continue;
    const b = Number(c[1]);
    per[ip] += b;
    total += b;
  }
  return { per, total };
}

// ─── conntrack ─────────────────────────────────────────────────────────

/** Verbindungen eines Geräts vergessen (beim Wegwechsel: keine alte NAT-Zuordnung bleibt hängen). */
function conntrackArgs(device) {
  assertIpv4(device);
  return [['-D', '-s', device], ['-D', '-d', device]];
}

// ─── keepalived ────────────────────────────────────────────────────────

/**
 * keepalived.conf der Haus-Router-Adresse(n): je Adresse eine VRRP-Instanz (A = GC_HOUSE, optional B = GC_HOUSE_B für
 * die Lastverteilung, eigene Kennung und Priorität), Start als BACKUP, advert_int 1 (Wechsel nach ≈ 3–4 s), Kennwort,
 * mit Partnern Unicast und check_unicast_src (nur Anzeigen der bekannten Partner zählen), Prüfskript (Gateway
 * bereit?) und Meldeskript (Zustand je Instanz in eine Datei).
 *   preemptDelay 0      → nopreempt: ein zurückkehrendes Gateway nimmt die Adresse nicht zurück (Schritt 5)
 *   preemptDelay 1…1000 → preempt_delay: es holt „seine“ Adresse (höhere Priorität) nach so vielen Sekunden zurück –
 *                         bei der Lastverteilung stellt sich so die normale Verteilung A/B wieder ein (Schritt 6)
 */
// Skripte über /bin/sh: Docker hängt /run (tmpfs der Compose-Dateien) mit noexec ein. Direkt aufgerufen liefen sie nie,
// und keepalived wertet ein Prüfskript, das sich nicht starten lässt, als bestanden.
const SH = '/bin/sh';
function keepalivedConf({ iface, lanIp, vip, prefix, vrid, priority, peers, auth, runDir, b = null, preemptDelay = 0 }) {
  assertIface(iface);
  assertPrefix(prefix);
  assertAuth(auth);
  assertInt(preemptDelay, 0, 1000, 'preempt delay');
  if (!/^\/[A-Za-z0-9_/.-]{1,80}$/.test(runDir || '') || runDir.includes('..')) throw new Error('bad run dir');
  const list = (peers || []).map(assertIpv4);
  const unicast = list.length ? [
    `    unicast_src_ip ${assertIpv4(lanIp)}`,
    '    unicast_peer {',
    ...list.map((p) => `        ${p}`),
    '    }',
    '    check_unicast_src',
  ] : [];
  const instance = (name, x) => {
    assertIpv4(x.vip);
    assertInt(x.vrid, 1, 255, 'vrid');
    assertInt(x.priority, 1, 254, 'priority');
    return [
      `vrrp_instance ${name} {`,
      '    state BACKUP',
      `    interface ${iface}`,
      `    virtual_router_id ${x.vrid}`,
      `    priority ${x.priority}`,
      '    advert_int 1',
      preemptDelay ? `    preempt_delay ${preemptDelay}` : '    nopreempt',
      ...unicast,
      '    authentication {',
      '        auth_type PASS',
      `        auth_pass ${auth}`,
      '    }',
      '    virtual_ipaddress {',
      `        ${x.vip}/${prefix} dev ${iface}`,
      '    }',
      '    track_script {',
      '        gc_house_ready',
      '    }',
      `    notify "${SH} ${runDir}/notify.sh"`,
      '}',
      '',
    ];
  };
  if (b && (b.vrid === vrid || b.vip === vip)) throw new Error('address B must differ from A');
  return [
    '# GateControl Haus-Failover – vom Gateway geschrieben, nicht von Hand ändern',
    'global_defs {',
    '    enable_script_security',
    '    script_user root',
    `    router_id gc-house-${vrid}`,
    '    vrrp_garp_master_refresh 60',
    '}',
    '',
    'vrrp_script gc_house_ready {',
    `    script "${SH} ${runDir}/check.sh"`,
    '    interval 2',
    '    timeout 2',
    '    fall 2',
    '    rise 2',
    '}',
    '',
    ...instance(INSTANCE, { vip, vrid, priority }),
    ...(b ? instance(INSTANCE_B, b) : []),
  ].join('\n');
}

/** Prüfskript: das Gateway schreibt alle paar Sekunden „ok“ in `ready`; fehlt es oder ist es älter als 30 s → Fehler. */
function checkScript(runDir) {
  return [
    '#!/bin/sh',
    `f=${runDir}/ready`,
    '[ "$(cat "$f" 2>/dev/null)" = ok ] || exit 1',
    'age=$(( $(date +%s) - $(stat -c %Y "$f" 2>/dev/null || echo 0) ))',
    '[ "$age" -lt 30 ]',
    '',
  ].join('\n');
}

/**
 * Meldeskript: keepalived ruft es mit TYPE NAME STATE PRIORITY – der Zustand landet je Instanz in einer Datei:
 * GC_HOUSE → `state` (Adresse A), GC_HOUSE_B → `state.b` (Adresse B der Lastverteilung).
 */
function notifyScript(runDir) {
  return [
    '#!/bin/sh',
    'case "$3" in MASTER|BACKUP|FAULT|STOP) ;; *) exit 0 ;; esac',
    `case "$2" in ${INSTANCE}) f=state ;; ${INSTANCE_B}) f=state.b ;; *) exit 0 ;; esac`,
    `printf '%s %s\\n' "$3" "$(date +%s)" > ${runDir}/$f.tmp && mv ${runDir}/$f.tmp ${runDir}/$f`,
    '',
  ].join('\n');
}

/** Startargumente: nur VRRP, eigene PID-Dateien (läuft neben dem keepalived von Scan-Egress). */
function keepalivedArgs(runDir) {
  return ['--vrrp', '-l', '-D', '-f', `${runDir}/keepalived.conf`, '-p', `${runDir}/keepalived.pid`, '-r', `${runDir}/vrrp.pid`, '-c', `${runDir}/checkers.pid`];
}

/** `ip -4 -o addr show dev X` enthält die Router-Adresse? */
function holdsVip(text, vip) {
  const want = `${assertIpv4(vip)}/`;
  return String(text || '').split(/\s+/).some((w) => w.startsWith(want));
}

/** Inhalt der Datei `state` → { state, at } */
function parseState(text) {
  const m = /^(MASTER|BACKUP|FAULT|STOP)\s+(\d{1,12})/.exec(String(text || '').trim());
  return m ? { state: m[1], at: Number(m[2]) * 1000 } : null;
}

module.exports = {
  TABLE, PRIO_MAIN, PRIO_HOUSE, CHAIN_FWD, CHAIN_LTE, CHAIN_OUT, CHAIN_NAT, JUMPS, INSTANCE, INSTANCE_B,
  tableRoutes, flushTableArgs, showTableArgs, hasDefault, ruleMainArgs, ruleHouseArgs, ruleDelPrioArgs, ourRules,
  newChainArgs, flushChainArgs, delChainArgs, jumpArgs, outRules, fwdRules, lteRules, throttleRules, natRules, listArgs, parseLteBytes, rateOf,
  conntrackArgs, keepalivedConf, checkScript, notifyScript, keepalivedArgs, holdsVip, parseState, parseIpv4,
};
