'use strict';

// Welches iptables kann der Kernel dieses Hosts? (docs/platform-check.md „iptables: nf_tables oder legacy“)
//
// Im Image liegen beide Fassungen: über nf_tables und legacy (x_tables). Synology DSM und alte Kernel können nur
// legacy; Raspberry Pi OS ab Kernel 6.18 und andere neue Kernel haben x_tables gar nicht mehr. Beim Start wird
// einmal gewählt, geprüft und nach /run/gc-iptables geschrieben; /usr/local/bin/iptables (native/gc-iptables.sh)
// reicht jeden Aufruf an diese Fassung weiter.
//
//  1. Wo liegen die Regeln des Hosts (Docker, Firewall)? Diese Fassung zuerst: ein ACCEPT in der einen hebt eine
//     Policy DROP in der anderen nicht auf. Ohne Regeln des Hosts: legacy, wie bisher.
//  2. Probe mit echten Regeln in einer eigenen Kette je Tabelle, die von keiner Kette angesprungen wird. Scheitert
//     sie, die andere Fassung.
//  3. In der nicht gewählten Fassung nur das wegräumen, was das Gateway selbst angelegt hat (Ketten GC_…) – Reste
//     einer Version, die sie noch benutzt hat. Tabellen, die es dort nicht gibt, werden dafür nicht angelegt.
//
// Nativ installiert (Proxmox-LXC) gibt es nur das iptables der Distribution: hier passiert dann nichts.

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const logger = require('../logger');

const BINS = Object.freeze({ legacy: '/usr/local/bin/xtables-legacy-multi', nft: '/usr/sbin/xtables-nft-multi' });
const CHOICE_FILE = '/run/gc-iptables';
const CHAIN = 'GC_PROBE_IPT';
const OWN_CHAIN = /^GC_(?:HOUSE|UPLINK|PROBE|EDGE)(?:_[A-Z]+)?$/;
const TABLES = ['filter', 'nat'];
const SRC = '192.0.2.253/32'; // RFC 5737, nie in Gebrauch

// Was die Funktionen brauchen: Notleitung (Sperre, Zähler), Haus-Failover (Weiterleiten, NAT), Freigaben (445)
const PROBE_RULES = Object.freeze({
  filter: [
    ['-s', SRC, '-p', 'udp', '--dport', '9', '-j', 'DROP'],
    ['-s', SRC, '-p', 'icmp', '--icmp-type', 'redirect', '-j', 'DROP'],
    ['-s', SRC],
  ],
  nat: [
    ['-s', SRC, '-j', 'MASQUERADE'],
    ['-d', SRC, '-p', 'tcp', '--dport', '445', '-j', 'REDIRECT', '--to-ports', '1445'],
  ],
});

let current = { managed: false, backend: null, ok: null, error: null };

function defaultExec(bin, args) {
  return new Promise((resolve) => execFile(bin, args, { timeout: 6000 }, (e, so, se) => resolve({ ok: !e, stdout: String(so || ''), stderr: String(se || (e ? e.message : '')) })));
}
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const exists = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } };
const firstLine = (s) => (String(s || '').trim().split('\n').find((l) => l.trim() && !/modprobe/.test(l)) || '').slice(0, 160);

/**
 * Umleitung der Freigaben (src/near/redirect.js), die einzige eigene Regel ohne eigene Kette. Zählt nicht als Regel
 * des Hosts; gelöscht wird sie nur mit ihren genauen Werten (dropFromOther), nie nach diesem Muster.
 */
const OWN_REDIRECT = /^-A PREROUTING -d \S+\/32 -p tcp (?:-m tcp )?--dport 445 -j REDIRECT --to-ports \d+$/;
/** Ist das eine Regel oder Kette des Gateways? (Zeile aus iptables-save bzw. -S) */
function isOwn(line) {
  const words = line.split(/\s+/);
  const j = words.indexOf('-j');
  return OWN_CHAIN.test(words[1] || '') || (j > 0 && OWN_CHAIN.test(words[j + 1] || '')) || OWN_REDIRECT.test(line);
}

/** Tabellen, die es in dieser Fassung schon gibt – nur gelesen, legt keine an */
async function presentTables(backend, { exec, read }, family = 4) {
  if (backend === 'legacy') {
    const t = read(family === 6 ? '/proc/net/ip6_tables_names' : '/proc/net/ip_tables_names');
    return TABLES.filter((x) => t.split('\n').includes(x));
  }
  const r = await exec('nft', ['list', 'tables', family === 6 ? 'ip6' : 'ip']);
  const lines = r.ok ? r.stdout.split('\n').map((l) => l.trim()) : [];
  return TABLES.filter((x) => lines.includes(`table ${family === 6 ? 'ip6' : 'ip'} ${x}`));
}

/** Regeln, die nicht vom Gateway sind: { rules, drop } – drop: Policy DROP in FORWARD */
async function hostRules(backend, io) {
  let rules = false;
  let drop = false;
  for (const t of await presentTables(backend, io)) {
    const r = await io.exec(BINS[backend], ['iptables', '-w', '-t', t, '-S']);
    for (const line of r.ok ? r.stdout.split('\n').map((l) => l.trim()) : []) {
      if (line === '-P FORWARD DROP') drop = true;
      else if (/^-[AN] /.test(line) && !isOwn(line)) rules = true;
    }
  }
  if (backend === 'nft' && !rules) {
    const r = await io.exec('nft', ['list', 'tables']); // Docker mit eigenen nft-Tabellen
    if (r.ok && /docker/i.test(r.stdout)) rules = true;
  }
  return { rules, drop };
}

/** Eigene Regeln und Ketten dieser Fassung entfernen, sonst nichts */
async function removeOwn(backend, io) {
  let removed = 0;
  for (const family of [4, 6]) {
    const cmd = family === 6 ? 'ip6tables' : 'iptables';
    for (const t of await presentTables(backend, io, family)) {
      const run = (...a) => io.exec(BINS[backend], [cmd, '-w', '-t', t, ...a]);
      const r = await run('-S');
      if (!r.ok) continue;
      const lines = r.stdout.split('\n').map((l) => l.trim());
      const chains = lines.filter((l) => l.startsWith('-N ')).map((l) => l.slice(3)).filter((c) => OWN_CHAIN.test(c));
      for (const l of lines) {
        if (!l.startsWith('-A ') || OWN_CHAIN.test(l.split(/\s+/)[1]) || OWN_REDIRECT.test(l) || !isOwn(l)) continue;
        if ((await run('-D', ...l.split(/\s+/).slice(1))).ok) removed += 1;
      }
      for (const c of chains) await run('-F', c);
      for (const c of chains) if ((await run('-X', c)).ok) removed += 1;
    }
  }
  return removed;
}

/** Echte Regeln in einer eigenen, nirgends angesprungenen Kette → { ok, table, error } */
async function probe(backend, { exec }) {
  for (const t of TABLES) {
    const run = (...a) => exec(BINS[backend], ['iptables', '-w', '-t', t, ...a]);
    await run('-F', CHAIN); await run('-X', CHAIN); // Rest eines abgebrochenen Starts
    let bad = null;
    const n = await run('-N', CHAIN);
    if (!n.ok) bad = n;
    else {
      for (const rule of PROBE_RULES[t]) {
        const r = await run('-A', CHAIN, ...rule);
        if (!r.ok) { bad = r; break; }
      }
      await run('-F', CHAIN); await run('-X', CHAIN);
    }
    if (bad) return { ok: false, table: t, error: firstLine(bad.stderr) };
  }
  return { ok: true, table: null, error: null };
}

/**
 * Einmal beim Start, vor allem, was iptables benutzt. Wirft nie.
 * → { managed, backend: 'nft'|'legacy'|null, ok, error }
 */
async function chooseIptables({ exec = defaultExec, read = readText, has = exists, write = (b) => fs.writeFileSync(CHOICE_FILE, `${b}\n`), env = process.env } = {}) {
  if (!has(BINS.legacy) || !has(BINS.nft)) { current = { managed: false, backend: null, ok: null, error: null }; return current; }
  const io = { exec, read };
  try {
    const forced = ['nft', 'legacy'].includes(env.GC_IPTABLES) ? env.GC_IPTABLES : null;
    let order;
    if (forced) order = [forced];
    else {
      const l = await hostRules('legacy', io);
      const n = await hostRules('nft', io);
      const nftFirst = l.drop !== n.drop ? n.drop : (!l.rules && n.rules);
      order = nftFirst ? ['nft', 'legacy'] : ['legacy', 'nft'];
    }
    const failed = [];
    let backend = null;
    let table = null; // was der zuerst versuchten Fassung fehlt
    for (const b of order) {
      const p = await probe(b, io);
      if (p.ok) { backend = b; break; }
      table = table || p.table;
      failed.push(`${b} (${p.table}): ${p.error}`);
    }
    const use = backend || order[0];
    env.GC_IPTABLES_BACKEND = use; // für alle Kindprozesse; die Datei für `docker exec`
    try { write(use); } catch (err) { logger.debug({ err: err.message }, 'iptables: choice not written'); }
    current = { managed: true, backend, ok: !!backend, table: backend ? null : table, error: backend ? null : failed.join(' | ').slice(0, 300) };
    let removed = 0;
    if (backend) removed = await removeOwn(backend === 'nft' ? 'legacy' : 'nft', io);
    if (backend) logger.info({ backend, ...(failed.length ? { notUsable: failed } : {}), ...(removed ? { removedFromOther: removed } : {}) }, 'iptables: backend chosen');
    else logger.error({ err: current.error }, 'iptables: neither nf_tables nor legacy works completely on this host — the data limit of the backup line, house failover and shares on port 445 may not work');
  } catch (err) {
    logger.warn({ err: err.message }, 'iptables: backend not chosen, using legacy');
    current = { managed: true, backend: null, ok: null, error: String(err.message).slice(0, 200) };
  }
  return current;
}

/**
 * Eine einzelne eigene Regel (Argumente mit -D) auch in der nicht gewählten Fassung löschen – dort liegt sie noch,
 * wenn eine frühere Version sie so gesetzt hat. Nur, wenn es die Tabelle dort gibt.
 */
async function dropFromOther(table, args, { exec = defaultExec, read = readText } = {}) {
  if (!current.managed || !current.backend) return;
  const other = current.backend === 'nft' ? 'legacy' : 'nft';
  if (!(await presentTables(other, { exec, read })).includes(table)) return;
  for (let i = 0; i < 8; i++) if (!(await exec(BINS[other], ['iptables', ...args])).ok) break;
}

/** Ergebnis der Wahl (Selbsttest) */
function iptablesState() { return current; }

module.exports = { chooseIptables, iptablesState, dropFromOther, isOwn, BINS, CHOICE_FILE };
