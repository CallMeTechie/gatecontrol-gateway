'use strict';

// Kern des Gateways (docs/feature-con10er-integration.md, Abschnitt 7): Config-Pull,
// Proxy (HTTP/TCP/UDP), Verwaltungs-API, Herzschlag, Selbsttest, Rekey und –
// optional – WireGuard. Beide Profile starten ihn:
//
//   src/profiles/home.js       Home-Gateway: Kern + Heimnetz-Module über `ext`
//   src/profiles/container.js  Container-Gateway (CON10ER): nur der Kern
//
// `transport` sagt, wie GateControl das Gateway erreicht (Adresse der Listener,
// WireGuard ja/nein, Host-Guard), `ext` hängt Profil-Module an feste Stellen.
// Die Reihenfolge entspricht dem bisherigen bootstrap.js: Listener vor dem
// ersten Config-Pull, Herzschlag zuletzt.

const http = require('node:http');
const express = require('express');
const { ConfigStore } = require('./sync/configStore');
const { Poller, createConfigFetcher } = require('./sync/poller');
const { fetchConfig, checkHash } = require('./sync/syncClient');
const { configHash } = require('./sync/configHash');
const { Router } = require('./proxy/router');
const { createHttpProxy } = require('./proxy/http');
const { TcpProxyManager } = require('./proxy/tcp');
const { UdpProxyManager, udpOptionsFromEnv } = require('./proxy/udp');
const { createApiServer } = require('./api/server');
const { createConfigChangedRouter } = require('./api/routes/configChanged');
const { createSelfUpdateRouter } = require('./api/routes/selfUpdate');
const { createStatusRouter } = require('./api/routes/status');
const { createProbeRouter } = require('./api/routes/probe');
const { createSelfCheckRunner } = require('./health/selfCheckRunner');
const { tcpProbe } = require('./health/selfCheck');
const { startHeartbeatTicker } = require('./heartbeat');
const { createRekeyManager } = require('./rekey');
const logger = require('./logger');

/**
 * L4-Routen im Modus direct: kein Listener je Port, GateControl spricht sie per
 * SNI `l4-<routeId>.gw.internal` am TLS-Listener an (src/core/transport/direct.js).
 * Gleiche Schnittstelle wie TcpProxyManager, soweit der Kern sie nutzt.
 */
class SniL4Routes {
  constructor() { this.routes = []; }
  async setRoutes(routes) { this.routes = Array.isArray(routes) ? routes : []; }
  byId(id) { return this.routes.find((r) => r.id === id) || null; }
  listListenerPorts() { return []; }
  listListenerIssues() { return []; }
  listDirectRoutes() { return []; }
  async stopAll() { this.routes = []; }
}

const noWireguard = Object.freeze({ getStatus: async () => ({ interface: {}, peers: [] }) });

/**
 * @param {object} opts
 * @param {object} opts.config            übersetzte gateway.env (src/core/config.js)
 * @param {string} opts.envPath           Ort der gateway.env (Rekey)
 * @param {Function} [opts.onRestart]     neu starten nach neuen Zugangsdaten
 * @param {object} [opts.hooks]           Rückmeldungen an die Einrichtungsseite (home)
 * @param {object} opts.transport         { bindIp, wireguard|null, hostGuard|null, probeHostAllowed,
 *                                          probeTcp?, l4ViaSni?, udp?, rekey?, selfUpdateManaged?, extraApiBindIps? }
 * @param {object} [opts.ext]             Profil-Erweiterungen (siehe unten)
 * @param {Function} opts.libComputeHash  computeHash aus @callmetechie/gatecontrol-config-hash
 */
async function startCore({ config, envPath, onRestart, hooks = {}, transport, ext = {}, libComputeHash }) {
  const ctx = { config, hooks, transport };

  // 1. Transport hoch (WireGuard nur bei tunnel)
  if (transport.wireguard) {
    await transport.wireguard.writeConfAndBringUp(config);
    hooks.onStage?.('wg_up');
  }
  if (ext.afterTransportUp) await ext.afterTransportUp(ctx);

  // 2. Zustand im Speicher
  const store = new ConfigStore();
  const router = new Router();
  const tcpMgr = transport.l4ViaSni
    ? new SniL4Routes()
    : new TcpProxyManager({ bindIp: transport.bindIp, hostGuard: transport.hostGuard || null });
  // UDP-Routen (docs/udp.md): Leerlauf GC_UDP_IDLE_TIMEOUT_S, Obergrenze GC_UDP_MAX_SESSIONS
  const udpMgr = transport.udp === false
    ? null
    : new UdpProxyManager({ bindIp: transport.bindIp, hostGuard: transport.hostGuard || null, ...udpOptionsFromEnv() });
  Object.assign(ctx, { store, router, tcpMgr, udpMgr });

  if (ext.init) await ext.init(ctx);

  // 3. Neue Konfiguration → anwenden
  store.on('change', async ({ cfg, hash }) => {
    logger.info({ hash, httpRoutes: cfg.routes.length, l4Routes: cfg.l4_routes.length, udpRoutes: store.udpRoutes.length }, 'Applying new config');
    if (ext.onConfig) await ext.onConfig(cfg, ctx);
    router.setRoutes(cfg.routes);
    await tcpMgr.setRoutes(cfg.l4_routes);
    if (udpMgr) await udpMgr.setRoutes(store.udpRoutes);
    if (ext.afterRoutes) await ext.afterRoutes(cfg, ctx);
  });

  // „Schlüssel erneuern“ (docs/key-rotation.md) – nur mit WireGuard-Schlüsseln
  const rekey = transport.rekey === false ? null : createRekeyManager({
    envPath,
    getConfig: () => config,
    logger,
    onRestart: typeof onRestart === 'function' ? onRestart : () => process.exit(1),
  });
  ctx.rekey = rekey;
  const rekeySignal = (source) => (rekey ? rekey.signal(source) : logger.debug({ source }, 'rekey signal ignored (no WireGuard transport)'));

  // 4. Poller (erster Abruf erst, wenn die Listener stehen)
  const poller = new Poller({
    intervalMs: config.pollIntervalS * 1000,
    debounceMs: 500,
    fetcher: createConfigFetcher({
      store,
      getConfig: () => config,
      checkHash,
      fetchConfig,
      // Mit `features` rechnet der Server den Hash wie configHash() (Vertrag Phase 3a).
      computeHash: (cfgBody) => configHash(cfgBody, libComputeHash),
      onRekey: (source) => rekeySignal(source),
    }),
  });
  ctx.poller = poller;

  // 5. HTTP-Proxy (lauscht vor dem ersten Abruf)
  const httpProxyServer = createHttpProxy({
    router,
    hostGuard: transport.hostGuard || null,
    probeName: transport.probeName ?? null,
    onUpstreamUnreachable: ext.onUpstreamUnreachable,
  });
  await new Promise((r) => httpProxyServer.listen(config.proxyPort, transport.bindIp, r));
  logger.info({ bind: `${transport.bindIp}:${config.proxyPort}` }, 'HTTP proxy listening');
  ctx.httpProxyServer = httpProxyServer;

  // Gemeinsamer Selbsttest – /api/status und Herzschlag
  const runHealthCheck = createSelfCheckRunner({
    config, store, tcpMgr, udpMgr,
    wireguard: transport.wireguard || noWireguard,
    bindIp: transport.bindIp,
    l4ViaSni: !!transport.l4ViaSni,
  });
  ctx.runHealthCheck = runHealthCheck;

  // 6. Verwaltungs-API
  const apiApp = createApiServer({
    bindIp: transport.bindIp,
    port: config.apiPort,
    expectedToken: config.gatewayToken,
    publicRoutes: ext.publicApiRoutes ? (app) => ext.publicApiRoutes(app, ctx) : null,
    routerFactories: {
      '/api': () => {
        const mergeRouter = express.Router();
        mergeRouter.use(createConfigChangedRouter({ poller }));
        if (ext.apiRoutesEarly) ext.apiRoutesEarly(mergeRouter, ctx);
        mergeRouter.use(createStatusRouter({
          getSelfCheckResult: ext.decorateStatus
            ? async () => ext.decorateStatus(await runHealthCheck(), ctx)
            : runHealthCheck,
        }));
        mergeRouter.use(createProbeRouter({
          lanProbeFn: async () => {
            if (!config.lanProbeTarget) return { skipped: true };
            const [host, port = 80] = config.lanProbeTarget.split(':');
            return tcpProbe(host, parseInt(port, 10));
          },
          tcpProbe: transport.probeTcp || (async (h, p) => (await tcpProbe(h, p)).reachable),
          isHostAllowed: transport.probeHostAllowed,
        }));
        mergeRouter.use(createSelfUpdateRouter({ stateDir: config.stateDir, managed: !!transport.selfUpdateManaged }));
        if (ext.apiRoutes) ext.apiRoutes(mergeRouter, ctx);
        return mergeRouter;
      },
    },
  });
  const apiServer = apiApp.listen(config.apiPort, transport.bindIp, () => {
    logger.info({ bind: `${transport.bindIp}:${config.apiPort}` }, 'Management API listening');
  });
  ctx.apiApp = apiApp;
  ctx.apiServer = apiServer;
  // weitere Adressen derselben API (Container-Profil: Loopback für den Healthcheck)
  ctx.extraApiServers = [];
  for (const ip of transport.extraApiBindIps || []) {
    if (ip === transport.bindIp) continue;
    const s = http.createServer(apiApp);
    await new Promise((resolve, reject) => {
      s.once('error', reject);
      s.listen(config.apiPort, ip, () => { s.off('error', reject); resolve(); });
    });
    logger.info({ bind: `${ip}:${config.apiPort}` }, 'Management API listening');
    ctx.extraApiServers.push(s);
  }

  // 7. Erster Config-Pull jetzt (Listener stehen); Fehler sind erlaubt
  try {
    await poller._runOnce();
    logger.info('Initial config poll successful');
  } catch (err) {
    logger.warn({ err: err.message }, 'Initial config poll failed — gateway starting with empty route table; Poller will retry with backoff');
  }
  poller.start();

  if (ext.afterPoll) await ext.afterPoll(ctx);

  // 8. Herzschlag zuletzt
  ctx.hb = startHeartbeatTicker({
    serverUrl: config.serverUrl,
    apiToken: config.apiToken,
    intervalMs: config.heartbeatIntervalS * 1000,
    onResult: (r) => {
      ctx.lastHeartbeat = { ok: !!(r && r.ok), status: r ? r.status : null, at: Date.now() };
      try { hooks.onHeartbeat?.(r); } catch (err) { logger.warn({ err: err.message }, 'setup page: heartbeat result not applied'); }
      if (r && r.ok && r.rekey) rekeySignal('heartbeat');
    },
    getHealth: async () => {
      // reconcile=true: der Herzschlag stößt auch die Selbstheilung an (fehlende L4-Listener)
      const health = await runHealthCheck({ reconcile: true });
      if (ext.extendHealth) await ext.extendHealth(health, ctx);
      health.config_hash = store.currentHash || null;
      return health;
    },
  });

  return ctx;
}

module.exports = { startCore, SniL4Routes };
