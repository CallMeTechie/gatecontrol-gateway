'use strict';
const { buildKeepalivedConf } = require('./keepalivedConfig');
const { buildRedirectRuleArgs } = require('./redirect');
const { SH } = require('../platform/shell');
const logger = require('../logger');

const RUN_DIR = '/run/keepalived';
const PID_FILE = `${RUN_DIR}/keepalived.pid`;

/**
 * Geht der Tunnel? Sonst gibt keepalived die Adresse an den Partner ab. Der Server antwortet auf Ping. Hat er das hier
 * noch nie getan (eine Firewall kann ihn sperren), zählt der letzte WireGuard-Handshake (höchstens 180 s alt).
 */
function healthScriptFor(hub) {
  return `#!/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
seen=${RUN_DIR}/ping-ok
if ping -c1 -W2 ${hub} >/dev/null 2>&1; then [ -e "$seen" ] || : >"$seen"; exit 0; fi
[ -e "$seen" ] && exit 1
last=$(wg show gatecontrol0 latest-handshakes 2>/dev/null | awk '{ if ($2 > m) m = $2 } END { print m + 0 }')
[ $(( $(date +%s) - \${last:-0} )) -lt 180 ]
`;
}

class NearManager {
  constructor({ io, iface, selfLanIp, peerLanIps, hubTunnelIp, dropFromOther = async () => {} }) {
    this.io = io;                 // { writeFile, chmod, mkdir, exec }
    this.iface = iface;
    this.selfLanIp = selfLanIp;
    this.peerLanIps = peerLanIps || [];
    this.hubTunnelIp = hubTunnelIp;
    this.dropFromOther = dropFromOther; // Rest der Regel in der anderen iptables-Fassung (src/platform/iptables.js)
    this._otherChecked = new Set();     // Umleitungen, deren Rest in der anderen Fassung schon weg ist
    this._failed = new Set();           // Umleitungen, die sich nicht setzen ließen
    this._role = 'none';
    this._lastSig = null;
    this._activeRedirects = new Map(); // key `${vip}:445->${toPort}` → {vip, toPort}
  }

  /** PURE: derive keepalived conf + health script from egress routes. */
  plan(egressRoutes) {
    const near = (egressRoutes || []).filter(r => r.vip_ip); // only Synology-near routes carry a VIP
    const healthScript = healthScriptFor(this.hubTunnelIp);
    const instances = near.map((r, idx) => ({
      name: `EGRESS_${r.id}`,
      vrid: 51 + (r.id % 200),  // assumes route_id < 201 (VRID 1..254); widen if IDs grow
      // Equal base priority on both gateways; keepalived breaks the tie by higher
      // unicast_src_ip. The `weight -60` tunnel-health gate (keepalivedConfig) is what
      // actually elects: a tunnel-dead master drops to 90, the healthy peer (150) wins.
      priority: 150 - idx,
      vip: r.vip_ip,
      vipPrefix: r.vip_prefix || 24,   // Review-I1: VIP must carry its prefix (not /32)
      unicastSrc: this.selfLanIp,
      unicastPeers: (Array.isArray(r.near_peers) && r.near_peers.length) ? r.near_peers : this.peerLanIps,
    }));
    const conf = buildKeepalivedConf({
      iface: this.iface, healthCheckCmd: `${SH} ${RUN_DIR}/health.sh`, instances,
    });
    return { instances, conf, healthScript };
  }

  // Nur der eigene keepalived (PID-Datei): das Haus-Failover (src/house) betreibt einen zweiten mit eigenen
  // PID-Dateien – ein `pkill keepalived` würde dessen Router-Adresse mitnehmen.
  async _keepalivedRunning() {
    const r = await this.io.exec('sh', ['-c', `p=$(cat ${PID_FILE} 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo yes || echo no`]);
    return r.ok && (r.stdout || '').includes('yes');
  }

  async _ensureRedirect(vip, toPort) {
    const c = await this.io.exec('iptables', buildRedirectRuleArgs('-C', vip, 445, toPort));
    const key = `${vip}:${toPort}`;
    if (!this._otherChecked.has(key)) {
      this._otherChecked.add(key);
      await this.dropFromOther('nat', buildRedirectRuleArgs('-D', vip, 445, toPort));
    }
    if (c.ok) { this._failed.delete(key); return; }
    const a = await this.io.exec('iptables', buildRedirectRuleArgs('-A', vip, 445, toPort));
    if (a.ok) { this._failed.delete(key); return; }
    // ohne sie antwortet die Freigabe auf Port 445 nicht, obwohl die Adresse da ist – einmal melden
    if (!this._failed.has(key)) logger.error({ err: String(a.stderr || '').trim().slice(0, 200) }, 'near: port 445 redirect not set — the share does not answer on its address');
    this._failed.add(key);
  }

  async _delRedirect(vip, toPort) {
    await this.io.exec('iptables', buildRedirectRuleArgs('-D', vip, 445, toPort));
    await this.dropFromOther('nat', buildRedirectRuleArgs('-D', vip, 445, toPort));
    this._failed.delete(`${vip}:${toPort}`);
  }

  /** Write the plan to /run/keepalived and (re)load keepalived. Owns the REDIRECT directly. */
  async apply(egressRoutes) {
    if (this.stopped) return;
    const near = (egressRoutes || []).filter(r => r.vip_ip);
    if (near.length > 0 && !this.selfLanIp) {
      logger.warn({}, 'near: skipping apply — no LAN IP (selfLanIp) resolved');
      return;
    }
    this._near = near;
    const p = this.plan(egressRoutes);
    const sig = JSON.stringify({
      conf: p.conf,
      health: p.healthScript,
      redirects: near.map(r => `${r.vip_ip}:445->${r.lan_listen_port}`).sort(),
    });
    const running = await this._keepalivedRunning();

    if (p.instances.length === 0) {
      if (running) await this.io.exec('sh', ['-c', `p=$(cat ${PID_FILE} 2>/dev/null) && kill "$p" 2>/dev/null; true`]);
      for (const { vip, toPort } of this._activeRedirects.values()) {
        await this._delRedirect(vip, toPort);
      }
      this._activeRedirects.clear();
      this._role = 'none';
      this._lastSig = sig;
      return;
    }

    // Churn guard: config unchanged AND keepalived already running → re-ensure only, no reload
    if (sig === this._lastSig && running) {
      for (const { vip, toPort } of this._activeRedirects.values()) {
        await this._ensureRedirect(vip, toPort);
      }
      return;
    }

    // Config changed or keepalived not running: write files and (re)start
    await this.io.mkdir(RUN_DIR, { recursive: true });
    await this.io.writeFile(`${RUN_DIR}/health.sh`, p.healthScript);
    await this.io.chmod(`${RUN_DIR}/health.sh`, 0o755);
    await this.io.writeFile(`${RUN_DIR}/keepalived.conf`, p.conf);

    if (!running) {
      // Rest eines hart beendeten keepalived: sonst hielten zwei Gateways die Adresse
      await this._dropVips(near);
      // NOTE: NO `-n` (no-daemonize) — foreground keepalived never exits, execFile's
      // 6s timeout would kill it → restart loop (Review-Critical). Let it daemonize.
      await this.io.exec('keepalived', ['-l', '-f', `${RUN_DIR}/keepalived.conf`, '-p', PID_FILE, '-r', `${RUN_DIR}/vrrp.pid`, '-c', `${RUN_DIR}/checkers.pid`, '-D']);
    } else {
      await this.io.exec('sh', ['-c', `p=$(cat ${PID_FILE} 2>/dev/null) && kill -HUP "$p" 2>/dev/null; true`]);
    }

    // Reconcile REDIRECTs: add new, remove stale, re-ensure all desired (idempotent)
    const desired = new Map();
    for (const r of near) {
      const key = `${r.vip_ip}:445->${r.lan_listen_port}`;
      desired.set(key, { vip: r.vip_ip, toPort: r.lan_listen_port });
    }
    for (const [key, { vip, toPort }] of desired) {
      if (!this._activeRedirects.has(key)) await this._ensureRedirect(vip, toPort);
    }
    for (const [key, { vip, toPort }] of this._activeRedirects) {
      if (!desired.has(key)) await this._delRedirect(vip, toPort);
    }
    for (const { vip, toPort } of desired.values()) {
      await this._ensureRedirect(vip, toPort);
    }

    this._activeRedirects = desired;
    this._lastSig = sig;

    logger.info({ vips: p.instances.map(i => i.vip) }, 'near: keepalived applied');
  }

  /** Adressen der Freigaben von der Schnittstelle nehmen, falls sie (ohne keepalived) noch da sind. */
  async _dropVips(near) {
    const shown = await this.io.exec('ip', ['-4', '-o', 'addr', 'show', 'dev', this.iface]);
    if (!shown.ok) return;
    for (const r of near) {
      const m = String(shown.stdout || '').split(/\s+/).find((w) => w.startsWith(`${r.vip_ip}/`));
      if (m) await this.io.exec('ip', ['-4', 'addr', 'del', m, 'dev', this.iface]);
    }
  }

  /**
   * Beim Beenden des Gateways (Update, Neustart, docker stop): keepalived ordentlich beenden, damit der Partner sofort
   * übernimmt. Ohne das bliebe die Adresse im Host-Netz liegen, solange das Gateway steht – und beide antworteten darauf.
   */
  async stop() {
    this.stopped = true;
    const near = this._near || [];
    if (!near.length) return;
    await this.io.exec('sh', ['-c', `p=$(cat ${PID_FILE} 2>/dev/null) && [ -n "$p" ] && kill "$p" 2>/dev/null || exit 0; i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; kill -9 "$p" 2>/dev/null; true`]);
    await this._dropVips(near);
  }

  /** Best-effort role for telemetry: master if we currently hold any VIP. */
  async getStatus(egressRoutes) {
    const near = (egressRoutes || []).filter(r => r.vip_ip);
    if (near.length === 0) return { vips: [], role: 'none' };
    const held = [];
    for (const r of near) {
      // grep -qF "<vip>/" — exact match (keepalived prints the prefix), avoids .25 matching .250.
      const res = await this.io.exec('sh', ['-c', `ip addr show dev ${this.iface} | grep -qF "${r.vip_ip}/" && echo yes || echo no`]);
      if (res.ok && (res.stdout || '').includes('yes')) held.push(r.vip_ip);
    }
    return { vips: near.map(r => r.vip_ip), role: held.length ? 'master' : 'backup', redirect: this._failed.size === 0 };
  }
}
module.exports = { NearManager, RUN_DIR };
