'use strict';

// Profil „container“ (GC_PROFILE=container): das Container-Gateway für CON10ER
// (docs/feature-con10er-integration.md, Abschnitte 5–7). Startet nur den Kern –
// Config-Pull, Proxy, API, Herzschlag, Selbsttest, Rekey – und keines der
// Heimnetz-Module. Ziele sind Docker-DNS-Namen; der Host-Guard lässt nur
// Adressen in den angehängten Netzen zu.
//
// Transporte (GC_TRANSPORT in der gateway.env):
//   tunnel  WireGuard (wireguard-go) im eigenen Netz-Namespace, Listener auf der Tunnel-IP
//   direct  TLS-1.3-Listener auf GC_DIRECT_PORT mit Pflicht-Client-Zertifikat, SNI-Demux
//   local   Klartext auf der eigenen Adresse im Netz con10er-gc (GC_LOCAL_NETWORK)
// In allen Modi zusätzlich 127.0.0.1:<api_port> für den Docker-Healthcheck.

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const { loadConfig, parseEnvFile, isRfc1918 } = require('../core/config');
const wireguard = require('../core/wireguard');
const { startCore } = require('../core');
const { tcpProbe } = require('../core/health/selfCheck');
const { createAttachedNetworks, networkNames, addressIn } = require('../core/net/attached');
const { createHostGuard } = require('../core/net/hostGuard');
const { DirectCertManager } = require('../core/transport/certManager');
const { createDirectListener, DIRECT_SOCKET } = require('../core/transport/direct');
const logger = require('../core/logger');

const ENV_WAIT_MS = 5_000;
const LOCAL_WAIT_MS = 5_000;
const CERT_RETRY_MS = 30_000;

function gatewayVersion() {
  try { return require('../../package.json').version; } catch (_e) { return null; }
}
const VERSION = gatewayVersion();

const isLoopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

/** Fähigkeiten des Container-Gateways (Herzschlag, 6.4) für den aktiven Modus. */
function capabilitiesFor(transport) {
  const caps = ['profile-container', 'docker-dns', 'path-routes'];
  if (transport === 'direct') caps.push('transport-direct');
  if (transport === 'local') caps.push('transport-local');
  // UDP-Routen nur im Tunnel (Abschnitt 4.4/6.2)
  if (transport === 'tunnel') caps.push('udp-routes');
  return caps;
}

/** Private Adresse (RFC 1918, ohne Link-Local) – Bedingung für den Modus local (6.3). */
function isPrivateIpv4(ip) {
  return net.isIPv4(ip) && isRfc1918(ip) && !ip.startsWith('169.254.');
}

function envApiPort(env = process.env) {
  const n = Number(env.GC_API_PORT);
  return Number.isInteger(n) && n >= 1024 && n < 65536 ? n : 9876;
}

/**
 * Kurzer Status (Vertrag Abschnitt 7) – für den Healthcheck ohne Token, nur von Loopback.
 * @param {{ transport: string|null, paired: boolean, serverReachable: boolean }} s
 */
function shortStatus(s) {
  return { ok: true, transport: s.transport || null, paired: !!s.paired, server_reachable: !!s.serverReachable, version: VERSION };
}

/** Statusseite vor der Kopplung (keine gateway.env): nur 127.0.0.1, nur Status und Health. */
function startUnpairedStatus(port, transport) {
  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && (url === '/api/status' || url === '/api/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(url === '/api/health' ? { ok: true } : shortStatus({ transport, paired: false, serverReachable: false })));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_paired"}');
  });
  return new Promise((resolve) => {
    server.once('error', (err) => { logger.warn({ err: err.message }, 'Status listener (unpaired) not started'); resolve(null); });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/** Auf die gateway.env warten (CON10ER schreibt sie per Docker-Archive-API nach /config). */
async function waitForConfig(envPath, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), load = loadConfig } = {}) {
  let lastErr = null;
  for (;;) {
    try { return load(envPath); } catch (err) {
      const msg = err.code === 'ENOENT' ? 'missing' : (err.issues ? err.issues.map((i) => (i.path || []).join('.')).join(',') : err.message);
      if (msg !== lastErr) {
        logger.info({ envPath, reason: msg }, 'Waiting for a valid gateway.env (written by CON10ER when pairing)');
        lastErr = msg;
      }
    }
    await sleep(ENV_WAIT_MS);
  }
}

/** Modus local: eigene Adresse im Netz con10er-gc (fest per GC_LOCAL_ADDRESS oder per PTR erkannt). */
async function waitForLocalAddress(config, attached, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let logged = false;
  for (;;) {
    const addr = config.localAddress || await addressIn(attached, config.localNetwork);
    if (addr && isPrivateIpv4(addr)) return addr;
    if (addr && !logged) logger.error({ addr }, 'local: address is not private — refusing to listen there');
    if (!addr && !logged) logger.info({ network: config.localNetwork }, 'local: waiting until the gateway is attached to the network');
    logged = true;
    attached.invalidate();
    await sleep(LOCAL_WAIT_MS);
  }
}

function minimalTelemetry(extra) {
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  return {
    gateway_version: VERSION,
    node_version: process.version,
    os_platform: process.platform,
    os_release: os.release(),
    arch: process.arch,
    runtime: 'container',
    cpu_cores: os.cpus().length,
    cpu_load_avg: os.loadavg(),
    mem_total: memTotal,
    mem_free: memFree,
    mem_used: memTotal - memFree,
    ...extra,
  };
}

/**
 * Container-Gateway starten. → ctx (wie startCore, dazu direct/certMgr/attached).
 * @param {{ envPath: string, onRestart?: Function, config?: object }} opts
 */
async function startContainer({ envPath, onRestart, config: given }) {
  logger.info({ version: VERSION }, 'Starting GateControl Container Gateway (profile container)');
  let preStatus = null;
  let config = given || null;
  if (!config) {
    let fileKv = {};
    try { fileKv = parseEnvFile(fs.readFileSync(envPath, 'utf8')); } catch (_e) { /* noch keine Datei */ }
    preStatus = await startUnpairedStatus(envApiPort({ ...process.env, ...fileKv }), fileKv.GC_TRANSPORT || process.env.GC_TRANSPORT || null);
    config = await waitForConfig(envPath);
    if (preStatus) await new Promise((r) => preStatus.close(r));
  }
  logger.info({ transport: config.transport, apiPort: config.apiPort, proxyPort: config.proxyPort }, 'Container gateway config loaded');

  const attached = createAttachedNetworks({ excludeIfaces: [wireguard.WG_INTERFACE] });
  // §10.5: einzige Ausnahme vom Host-Guard – GC_ALLOW_TARGETS (host:port, höchstens 4)
  const hostGuard = createHostGuard({ attached, blockedNetworks: () => [config.localNetwork], allowTargets: config.allowTargets || [] });
  const mode = config.transport;
  let bindIp;
  if (mode === 'tunnel') bindIp = config.tunnelIp;
  else if (mode === 'local') bindIp = await waitForLocalAddress(config, attached);
  else bindIp = '127.0.0.1';
  const localAddress = mode === 'local' ? bindIp : null;
  const caps = capabilitiesFor(mode);

  let certMgr = null;
  let direct = null;
  const statusOf = (ctx) => shortStatus({
    transport: mode,
    paired: true,
    serverReachable: !!(ctx.lastHeartbeat && ctx.lastHeartbeat.ok),
  });

  const ext = {
    publicApiRoutes: (app, ctx) => {
      // Healthcheck (Vertrag 7): ohne Token nur von Loopback; mit Token gilt die Anmeldung
      app.get('/api/status', (req, res, next) => {
        if (req.headers['x-gateway-token'] || req.socket[DIRECT_SOCKET] || !isLoopback(req.socket.remoteAddress)) return next();
        res.json(statusOf(ctx));
      });
    },
    decorateStatus: (result, ctx) => ({ ...result, ...statusOf(ctx) }),
    extendHealth: async (health, ctx) => {
      health.hostname = os.hostname();
      let networks = [];
      try { networks = await networkNames(attached); } catch (_e) { /* best-effort */ }
      health.profile = 'container';
      health.transport = mode;
      health.networks = networks;
      health.local_address = localAddress;
      health.capabilities = [...caps];
      health.telemetry = minimalTelemetry({
        profile: 'container',
        transport: mode,
        networks,
        local_address: localAddress,
        capabilities: [...caps],
        direct_cert: certMgr ? certMgr.telemetry() : null,
        direct_listener: direct ? direct.stats() : null,
      });
      if (ctx.rekey) { try { ctx.rekey.telemetry(health.telemetry); } catch (_e) { /* best-effort */ } }
    },
  };

  const ctx = await startCore({
    config,
    envPath,
    onRestart,
    hooks: {},
    libComputeHash: require('@callmetechie/gatecontrol-config-hash').computeConfigHash,
    ext,
    transport: {
      bindIp,
      wireguard: mode === 'tunnel' ? wireguard : null,
      hostGuard,
      probeHostAllowed: async (host, port) => (await hostGuard.check(host, { port })).ok,
      probeTcp: async (host, port) => {
        const r = await hostGuard.check(host, { port });
        return r.ok && (await tcpProbe(r.address, port)).reachable;
      },
      l4ViaSni: mode === 'direct',
      udp: mode === 'tunnel',
      rekey: mode === 'tunnel',
      selfUpdateManaged: true,
      // §10.3: probe.gw.internal beantwortet der HTTP-Proxy selbst
      probeName: config.gatewayName || os.hostname(),
      extraApiBindIps: ['127.0.0.1'],
    },
  });
  ctx.attached = attached;
  ctx.hostGuard = hostGuard;

  if (mode === 'direct') {
    certMgr = new DirectCertManager({
      dir: path.join(path.dirname(envPath), 'direct'),
      getConfig: () => config,
      onChange: (creds) => { if (direct) direct.updateCreds(creds); },
    });
    let creds = null;
    while (!creds) {
      try { creds = await certMgr.ensure(); } catch (err) {
        logger.warn({ err: err.message, status: err.response?.status }, 'direct: no certificate yet — retrying');
        await new Promise((r) => setTimeout(r, CERT_RETRY_MS));
      }
    }
    certMgr.start();
    direct = createDirectListener({
      creds,
      httpServer: ctx.httpProxyServer,
      apiServer: ctx.apiServer,
      l4Route: (id) => ctx.tcpMgr.byId(id),
      hostGuard,
    });
    await direct.listen(config.directPort, '0.0.0.0');
    logger.info({ port: config.directPort }, 'direct: mTLS listener ready (SNI http/api/l4-<id>.gw.internal)');
    ctx.certMgr = certMgr;
    ctx.direct = direct;
  }
  return ctx;
}

module.exports = { startContainer, capabilitiesFor, shortStatus, isPrivateIpv4, waitForConfig, waitForLocalAddress, startUnpairedStatus };
