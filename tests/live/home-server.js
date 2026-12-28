'use strict';

// Falscher GateControl-Server für tests/live/home-start.sh: liefert eine volle Konfiguration (Routen,
// Heimnetz-Funktionen) und schreibt den letzten Herzschlag nach /run/hb.json (je Gateway hb-<Token>.json), jede Anfrage nach /run/req.log,
// Berichte über gescheiterte Updates nach /run/reports.jsonl.
// Läuft im Image des Gateways, damit der Config-Hash aus derselben Bibliothek kommt.

const fs = require('node:fs');
const http = require('node:http');
const { computeConfigHash } = require('/app/node_modules/@callmetechie/gatecontrol-config-hash');
const { configHash } = require('/app/src/core/sync/configHash');

const LAN = process.env.T_LAN; // z. B. 192.168.77
const HUB = `${LAN}.10`;
// Token des Gateways → Gateway. home-start.sh hat eines, home-pair.sh zwei (T_PAIR=1): sie teilen sich die
// Router-Adresse des Haus-Failovers (.240) und die Adresse der Freigabe (.250).
const GATEWAYS = {
  a: { peer: 5, ip: `${LAN}.20`, partner: `${LAN}.21`, backup: '192.0.2.250', priority: 120 },
  c: { peer: 6, ip: `${LAN}.21`, partner: `${LAN}.20`, backup: '192.0.2.251', priority: 110 },
};
const PAIR = process.env.T_PAIR === '1';

function configOf(g) {
  const cfg = {
    config_hash_version: 1,
    peer_id: g.peer,
    routes: [{ id: 1, domain: 'nas.example.com', target_kind: 'gateway', target_lan_host: HUB, target_lan_port: 3000, wol_enabled: false }],
    l4_routes: [{ id: 2, listen_port: 12222, target_lan_host: HUB, target_lan_port: 3000 }],
    egress_routes: [{ id: 3, lan_listen_port: 14450, vip_ip: `${LAN}.250`, vip_prefix: 24, near_peers: [g.partner], tunnel_target_host: '10.8.0.1', tunnel_target_port: 3000, allowed_source_ips: [`${LAN}.99/32`] }],
    features: {
      timezone: 'Europe/Berlin',
      netwatch: { enabled: true },
      inetq: { enabled: true, targets: ['1.1.1.1'], speedtest: 'off' },
      presence: { enabled: true, macs: ['02:00:00:00:00:77'] },
      dns: { enabled: true, upstream: { provider: 'quad9' }, categories: {}, profiles: [{ id: 'std', name: 'Standard', deny: ['blocked.example.com'], macs: [] }], defaultProfile: 'std' },
      internal_dns: { server: '10.8.0.1', domains: ['vpn.example.com'], primary: 'vpn.example.com', resolve: true },
      cache: { enabled: true },
      print: { enabled: true, ocr: true },
      radio: { zigbee: 'auto', ble: { enabled: true } },
      wlanguard: { enabled: true },
      uplink: { enabled: true, router: '192.0.2.1', address: g.backup, prefix: 24, testIntervalMin: 1440, limitMb: 0, test: 0 },
      house: { enabled: true, mode: 'on', gen: 1, vip: `${LAN}.240`, prefix: 24, vrid: 77, priority: g.priority, peers: [g.partner], auth: 'abcd1234', router: `${LAN}.1`, devices: [`${LAN}.99`], limitMb: 0, dayLimitMb: 0, rateKbit: 1024 },
      ...(PAIR ? {} : { dhcp: { mode: 'on', gen: 1, subnet: `${LAN}.0/24`, router: `${LAN}.1`, self: g.ip, range: { start: `${LAN}.100`, end: `${LAN}.110` }, dns: { mode: 'self' }, reservations: [{ mac: '02:00:00:00:00:99', ip: `${LAN}.99`, name: 'geraet' }] } }),
    },
  };
  return { ...cfg, config_hash: configHash(cfg, computeConfigHash) };
}
const configs = Object.fromEntries(Object.entries(GATEWAYS).map(([k, g]) => [k, configOf(g)]));

http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const key = (/gc_gw_([a-f0-9])/.exec(req.headers.authorization || '') || [])[1] || 'a';
    const cfg = configs[key] || configs.a;
    fs.appendFileSync('/run/req.log', `${req.method} ${url.pathname}\n`);
    if (url.pathname.endsWith('/heartbeat')) for (const f of [`hb-${key}`, 'hb']) { fs.writeFileSync('/run/hb.tmp', body); fs.renameSync('/run/hb.tmp', `/run/${f}.json`); }
    if (url.pathname.endsWith('/update-report')) fs.appendFileSync('/run/reports.jsonl', `${body}\n`);
    if (url.pathname.endsWith('/config/check') && url.searchParams.get('hash') === cfg.config_hash) { res.statusCode = 304; return res.end(); }
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/config/check')) return res.end(JSON.stringify({ config_hash: cfg.config_hash }));
    if (url.pathname.endsWith('/config')) return res.end(JSON.stringify(cfg));
    return res.end('{"ok":true}');
  });
}).listen(3000, '0.0.0.0', () => fs.writeFileSync('/run/server-up', ''));
