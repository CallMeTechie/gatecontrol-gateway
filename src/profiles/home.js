'use strict';

const { loadConfig } = require('./config');
const wireguard = require('./wireguard');
const { ConfigStore } = require('./sync/configStore');
const { Poller, createConfigFetcher } = require('./sync/poller');
const { fetchConfig, checkHash } = require('./sync/syncClient');
const { Router } = require('./proxy/router');
const { createHttpProxy } = require('./proxy/http');
const { TcpProxyManager } = require('./proxy/tcp');
const { UdpProxyManager, udpOptionsFromEnv } = require('./proxy/udp');
const { EgressProxyManager } = require('./proxy/egress');
const { createApiServer } = require('./api/server');
const { createConfigChangedRouter } = require('./api/routes/configChanged');
const { createWolRouter } = require('./api/routes/wol');
const { createSelfUpdateRouter } = require('./api/routes/selfUpdate');
const { createStatusRouter } = require('./api/routes/status');
const { createProbeRouter } = require('./api/routes/probe');
const { makeDiscoveryClient } = require('./discovery/discoveryClient');
const { discoverMdns } = require('./discovery/mdns');
const { discoverSsdp } = require('./discovery/ssdp');
const { sweep } = require('./discovery/tcpSweep');
const { runScan } = require('./discovery/scanEngine');
const { ScanManager } = require('./discovery/scanManager');
const { createLanScanRouter } = require('./api/routes/lanScan');
const { createSelfCheckRunner } = require('./health/selfCheckRunner');
const { tcpProbe } = require('./health/selfCheck');
const { collectTelemetry, defaultGatewayIp } = require('./health/telemetry');
const { MdnsNameProbe } = require('./health/mdnsName');
const { sendMagicPacket, waitForReachable } = require('./wol');
const { startHeartbeatTicker } = require('./heartbeat');
const { computeConfigHash: libComputeHash } = require('@callmetechie/gatecontrol-config-hash');
const logger = require('./logger');
const os = require('node:os');
const { lanSubnets, ipInCidr } = require('./discovery/lanInterfaces');
const { EdgeLink } = require('./edge/gatewayLink');
const { createFeatureManager } = require('./features/manager');
const { configHash } = require('./features/config');
const { createFeaturesRouter } = require('./api/routes/features');
const { createCamerasRouter } = require('./api/routes/cameras');
const { createTranscodeRouter } = require('./api/routes/transcode');
const { VpnCertManager } = require('./vpncert/vpnCert');
const { createVpnStatusServer } = require('./setup/vpnHttps');
const { createStatusPageRouter } = require('./api/routes/statusPage');
const { createRekeyManager } = require('./setup/rekey');
const path = require('node:path');

const DEFAULT_ENV_PATH = process.env.GATEWAY_ENV_PATH || '/config/gateway.env';

// Build a host guard from the gateway's own physical-LAN subnets. Non-IPv4
// hosts (hostnames) pass — they resolve in the gateway's own resolver.
function makeHostGuard(gwIp) {
  const owned = lanSubnets(gwIp).map(s => {
    const [network, prefix] = s.cidr.split('/');
    return { network, prefix: Number(prefix) };
  });
  return (host) => {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true; // hostname → allow
    return owned.some(o => ipInCidr(host, o.network, o.prefix));
  };
}

/** Port der Statusseite im VPN (GC_SETUP_VPN_PORT, Standard 8643). */
function vpnStatusPort() {
  const n = Number(process.env.GC_SETUP_VPN_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8643;
}

/**
 * @param {{ config?: object, hooks?: object, envPath?: string, onRestart?: Function }} [opts]
 *   `config`: already loaded (index.js, after the setup page wrote gateway.env);
 *   `hooks`: feedback for the setup/status page (src/setup/controller.js);
 *   `envPath`/`onRestart`: where gateway.env lives and how to restart after
 *   new keys were stored (docs/key-rotation.md) — all optional.
 */
async function bootstrap(opts = {}) {
  const hooks = opts.hooks || {};
  const envPath = opts.envPath || DEFAULT_ENV_PATH;
  const config = opts.config || loadConfig(envPath);
  logger.info({ tunnelIp: config.tunnelIp, apiPort: config.apiPort, proxyPort: config.proxyPort }, 'Starting GateControl Home Gateway');

  // 1. Bring up WireGuard
  await wireguard.writeConfAndBringUp(config);
  hooks.onStage?.('wg_up');

  // 1b. Edge-Container (optional, docs/edge.md): Gateway-Socket für den
  //     Edge-Container (Relay zum Server, Pakete, gc.lan/mDNS/MQTT per RPC)
  //     und – für alte Compose-Dateien mit Edge im Host-Netz – die Netzgrenze
  //     des Edge-Benutzers. Ohne Edge-Dienst in der Compose-Datei tut das nichts.
  const edgeLink = new EdgeLink({ config });
  if (edgeLink.deployed()) {
    try { await edgeLink.sync(); } catch (err) { logger.warn({ err: err.message }, 'edge: initial sync failed'); }
    await edgeLink.start();
  }

  // 2. In-memory state
  const store = new ConfigStore();
  const router = new Router();
  const tcpMgr = new TcpProxyManager({ bindIp: config.tunnelIp });
  // UDP-Routen (docs/udp.md): Leerlauf GC_UDP_IDLE_TIMEOUT_S, Obergrenze GC_UDP_MAX_SESSIONS
  const udpMgr = new UdpProxyManager({ bindIp: config.tunnelIp, ...udpOptionsFromEnv() });
  const egressMgr = new EgressProxyManager();

  const { NearManager } = require('./near/nearManager');
  const fsp = require('node:fs/promises');
  const { execFile } = require('node:child_process');
  const nearIO = {
    writeFile: fsp.writeFile, chmod: fsp.chmod, mkdir: fsp.mkdir,
    exec: (bin, args) => new Promise(r => execFile(bin, args, { timeout: 6000 }, (e, so) => r({ ok: !e, stdout: so || '' }))),
  };
  // LAN-Kontext aus den bestehenden Discovery-Helfern (NICHT 'eth0' hartkodieren — Review-I2/I3):
  const { primaryLanIp: _primaryLanIp } = require('./discovery/lanInterfaces');
  const _gwIp = defaultGatewayIp();
  const _primarySubnet = lanSubnets(_gwIp).find(s => s.primary);
  // Hub = WG-Server-Peer-IP (fix pro Topologie); überschreibbar via env, Default 10.8.0.1.
  const HUB_TUNNEL_IP = process.env.GC_HUB_TUNNEL_IP || '10.8.0.1';
  const nearMgr = new NearManager({
    io: nearIO,
    iface: _primarySubnet?.iface || 'eth0',     // eth0 nur als Last-Resort-Fallback
    selfLanIp: _primaryLanIp(_gwIp),
    peerLanIps: [],                              // fallback only; server delivers near_peers per-route inside egress_routes
    hubTunnelIp: HUB_TUNNEL_IP,
  });

  const discoveryClient = makeDiscoveryClient({ serverUrl: config.serverUrl, apiToken: config.apiToken });
  const scanMgr = new ScanManager({
    config, discoveryClient, runScan,
    sources: { discoverMdns, discoverSsdp, sweep },
  });

  // Phase 3a: Netzwerk-Wächter, Internetqualität, Anwesenheit, USV — gesteuert
  // über `features` im Config-Pull (fehlt es, bleibt alles aus).
  const featureMgr = createFeatureManager({ config, defaultGatewayIp });
  // Funk: zigbee2mqtt spricht mit dem MQTT-Broker des Gateways (nur mit dem Edge-Volume)
  try { featureMgr.radio.attachMqtt(edgeLink.bridge ? edgeLink.bridge.mqtt : null); } catch (err) { logger.warn({ err: err.message }, 'radio: mqtt not attached'); }
  // DNS-Filter/Zeitzone mit der letzten Einstellung starten, bevor der erste
  // Config-Pull läuft (der Gateway-Host kann selbst auf den Filter zeigen).
  try { await featureMgr.restoreBoot(); } catch (err) { logger.warn({ err: err.message }, 'features: boot restore failed'); }

  // Notleitung (docs/uplink-failover.md): Ersatz-Internet über einen LTE-/5G-Router im Heimnetz.
  // Standardmäßig aus; der Selbsttest läuft trotzdem, damit das Portal zeigen kann, ob es hier geht.
  const { UplinkManager } = require('./uplink/uplink');
  const { excludeAddresses } = require('./discovery/lanInterfaces');
  // ohne Shell, mit Fehlertext (die Selbsttests unterscheiden daran die Gründe)
  const netIo = { exec: (bin, args) => new Promise((r) => execFile(bin, args, { timeout: 6000 }, (e, so, se) => r({ ok: !e, stdout: so || '', stderr: se || (e ? e.message : ''), code: e ? (e.code ?? 1) : 0 }))) };
  const uplinkMgr = new UplinkManager({
    config,
    io: netIo,
    reporter: require('./features/reporter').makeReporter({ serverUrl: config.serverUrl, apiToken: config.apiToken }),
    stateDir: config.stateDir,
    lan: () => {
      const gwIp = defaultGatewayIp();
      const s = lanSubnets(gwIp).find((x) => x.primary);
      return s ? { iface: s.iface, lanIp: _primaryLanIp(gwIp) } : null;
    },
    homeRouter: defaultGatewayIp,
    resolve: (host) => require('node:dns').promises.resolve4(host),
    excludeAddresses,
  });
  uplinkMgr.runSelfTest().catch((err) => logger.warn({ err: err.message }, 'uplink: self-test failed'));

  // Selbsttest „Was dieses Gateway kann“ (docs/platform-check.md): baut auf dem der Notleitung auf
  // und prüft die Bausteine der späteren Heimnetz-Schritte (routing, vip, dhcp, wer vergibt heute
  // Adressen). Ändert nichts dauerhaft; „Erneut prüfen“ kommt als features.platform_check.
  // DHCP-Rolle (docs/dhcp.md, Schritt 3 „DHCP einfach“): standardmäßig aus; Kea läuft im eigenen Dienst
  // dhcp (Volume /gc-dhcp) und startet nur, wenn der Server diesem Gateway die Rolle gibt.
  const { DhcpManager } = require('./dhcp/manager');
  const platformSys = require('./platform/sys');
  const { runtimeKind } = require('./health/telemetry');
  const gwRuntime = runtimeKind();
  const lanOf = () => {
    const gwIp = defaultGatewayIp();
    const s = lanSubnets(gwIp).find((x) => x.primary);
    return s ? { iface: s.iface, lanIp: _primaryLanIp(gwIp), cidr: s.cidr } : null;
  };
  const dhcpMgr = new DhcpManager({
    reporter: require('./features/reporter').makeReporter({ serverUrl: config.serverUrl, apiToken: config.apiToken }),
    stateDir: config.stateDir,
    lan: lanOf,
    homeRouter: defaultGatewayIp,
    macOf: (iface) => platformSys.macOf(iface),
    addressCheck: () => require('./platform/address').addressMode({ exec: (b, a) => netIo.exec(b, a), sys: platformSys, lan: lanOf(), runtime: gwRuntime }),
  });
  dhcpMgr.start();

  const { PlatformCheck } = require('./platform/selftest');
  const platformCheck = new PlatformCheck({
    io: netIo,
    uplink: uplinkMgr,
    lan: () => {
      const gwIp = defaultGatewayIp();
      const s = lanSubnets(gwIp).find((x) => x.primary);
      return s ? { iface: s.iface, lanIp: _primaryLanIp(gwIp), cidr: s.cidr } : null;
    },
    homeRouter: defaultGatewayIp,
    stateDir: config.stateDir,
    oui: (() => { const o = require('./netwatch/oui').makeOuiLookup(); return (mac) => (mac ? o.lookup(mac) : null); })(),
    // DHCP-Rolle: läuft der eigene Kea, ist Port 67 von uns belegt; „feste Adresse“ geht an die Rolle
    ownDhcp: () => dhcpMgr.ownKea(),
    runtime: gwRuntime,
    onAddress: (r) => dhcpMgr.setAddress(r),
    // Ausfallschutz (Schritt 4): Rolle und Herzschlag der DHCP-Rolle; Uhrzeit notfalls gegen eine Zeitquelle
    haInfo: () => dhcpMgr.haInfo(),
    clockProbe: () => require('./setup/checks').probeHttps('1.1.1.1'),
  });
  platformCheck.start();

  // Haus-Failover (docs/house-failover.md, Schritt 5): ausgewählte Geräte bekommen eine schwebende Router-Adresse
  // (keepalived/VRRP), die normal über den Heimrouter und bei aktiver Notleitung über den Ersatzrouter weiterleitet.
  // Standardmäßig aus; nur mit bestandenem Selbsttest routing + vip. Ereignisse gehen mit dem Bericht der Notleitung.
  const { HouseManager } = require('./house/house');
  const houseMgr = new HouseManager({
    io: netIo,
    lan: lanOf,
    uplink: () => uplinkMgr.houseView(),
    platform: () => platformCheck.platformCheck(),
    emit: (e) => uplinkMgr.pushEvent(e),
    excludeAddresses: (list) => excludeAddresses(list, 'house'),
    stateDir: config.stateDir,
  });

  // Zertifikat der VPN-Namen (docs/vpn-cert.md): nur, wenn der Server es diesem
  // Gateway weitergibt (`features.vpn_cert`); Abruf über den Tunnel.
  let vpnStatus = null; // Statusseite im VPN (unten)
  // MQTT-TLS mit dem Gerätezertifikat (docs/vpn-cert.md „MQTT mit dem Gerätezertifikat“): nur der
  // Broker, dessen Dateien dieser Container schreibt (neue Compose-Datei); Standard aus (features.mqtt_tls.vpn_cert)
  const brokerMqtt = edgeLink.bridge && edgeLink.bridge.mqtt && typeof edgeLink.bridge.mqtt.attachVpnCert === 'function' ? edgeLink.bridge.mqtt : null;
  const vpnCert = new VpnCertManager({
    dir: path.join(config.stateDir, 'vpn-cert'),
    apiToken: config.apiToken,
    tunnelIp: config.tunnelIp,
    serverIp: HUB_TUNNEL_IP,
    logger,
    // neues/entferntes Zertifikat → Statusseite im VPN und MQTT-TLS neu ausrichten
    onChange: () => {
      if (vpnStatus) vpnStatus.refresh();
      try { if (brokerMqtt) brokerMqtt.refresh(); } catch (err) { logger.warn({ err: err.message }, 'edge: MQTT TLS not refreshed'); }
    },
  });
  try {
    if (brokerMqtt) brokerMqtt.attachVpnCert({ vpnCert, tunnelIp: config.tunnelIp, portTaken: (port) => tcpMgr.listListenerPorts().includes(port) });
  } catch (err) { logger.warn({ err: err.message }, 'edge: device certificate not attached to MQTT'); }
  // Statusseite zusätzlich per HTTPS aus dem VPN (docs/setup-page.md): nur mit
  // Statusseite (nicht mit GC_SETUP_PAGE=off), Standard aus (features.setup_page.vpn_https)
  vpnStatus = typeof hooks.snapshotForVpn === 'function' ? createVpnStatusServer({
    snapshot: () => hooks.snapshotForVpn(),
    vpnCert,
    tunnelIp: config.tunnelIp,
    wgAddress: config.wg && config.wg.address,
    wgAllowedIps: config.wg && config.wg.allowedIps,
    port: vpnStatusPort(),
    logger,
  }) : null;
  try { hooks.attachVpnCert?.(() => vpnCert.status()); } catch (err) { logger.warn({ err: err.message }, 'setup page: vpn cert status not attached'); }

  // 3. On config change → apply
  store.on('change', async ({ cfg, hash }) => {
    logger.info({ hash, httpRoutes: cfg.routes.length, l4Routes: cfg.l4_routes.length, udpRoutes: store.udpRoutes.length }, 'Applying new config');
    try { featureMgr.apply(cfg.features); } catch (err) { logger.warn({ err: err.message }, 'features: apply failed'); }
    // Notleitung: fehlt features.uplink (älterer Server, aus), bleibt das Netz unberührt
    try { uplinkMgr.apply(cfg.features && cfg.features.uplink); } catch (err) { logger.warn({ err: err.message }, 'uplink: apply failed'); }
    // „Erneut prüfen“ (neue Kennung in features.platform_check.run)
    try { platformCheck.apply(cfg.features && cfg.features.platform_check); } catch (err) { logger.warn({ err: err.message }, 'platform check: apply failed'); }
    // DHCP-Rolle: fehlt features.dhcp (älterer Server, Rolle aus), bleibt Kea aus
    try { dhcpMgr.apply(cfg.features && cfg.features.dhcp); } catch (err) { logger.warn({ err: err.message }, 'dhcp: apply failed'); }
    // Haus-Failover: fehlt features.house (älterer Server, aus), bleibt das Netz unberührt
    try { houseMgr.apply(cfg.features && cfg.features.house); } catch (err) { logger.warn({ err: err.message }, 'house: apply failed'); }
    try {
      const f = cfg.features || {};
      vpnCert.apply(f.vpn_cert, { serverIp: f.internal_dns && f.internal_dns.server });
    } catch (err) { logger.warn({ err: err.message }, 'vpn cert: apply failed'); }
    try { if (vpnStatus) vpnStatus.apply(cfg.features && cfg.features.setup_page); } catch (err) { logger.warn({ err: err.message }, 'status page over the VPN: apply failed'); }
    try { if (brokerMqtt) brokerMqtt.applyVpnCert(cfg.features && cfg.features.mqtt_tls); } catch (err) { logger.warn({ err: err.message }, 'edge: MQTT TLS with the device certificate: apply failed'); }
    try { hooks.onConfig?.(cfg); } catch (err) { logger.warn({ err: err.message }, 'setup page: config not applied'); }
    router.setRoutes(cfg.routes);
    await tcpMgr.setRoutes(cfg.l4_routes);
    await udpMgr.setRoutes(store.udpRoutes);
    await egressMgr.setRoutes(cfg.egress_routes || []);
    await nearMgr.apply(cfg.egress_routes || []);
  });

  // „Schlüssel erneuern“ (docs/key-rotation.md): Signal aus Config-Check/-Pull,
  // Heartbeat-Antwort und config-changed-Push → neue gateway.env holen, neu starten.
  const rekey = createRekeyManager({
    envPath,
    getConfig: () => config,
    logger,
    onRestart: typeof opts.onRestart === 'function' ? opts.onRestart : () => process.exit(1),
  });

  // 4. Declare Poller (initial fetch runs LATER, after servers listen)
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
      onRekey: (source) => rekey.signal(source),
    }),
  });

  // 5. HTTP Proxy (listen BEFORE first poll — so config-change events during
  //    initial poll don't hit a non-listening proxy)
  const httpProxyServer = createHttpProxy({
    router,
    onUpstreamUnreachable: ({ domain, target }) => {
      if (target.wolMac) {
        logger.info({ domain, mac: target.wolMac }, 'Triggering WoL for unreachable upstream');
        sendMagicPacket(target.wolMac).catch(() => {});
      }
    },
  });
  await new Promise(r => httpProxyServer.listen(config.proxyPort, config.tunnelIp, r));
  logger.info({ bind: `${config.tunnelIp}:${config.proxyPort}` }, 'HTTP proxy listening');

  // Shared self-check runner — used by /api/status AND the heartbeat ticker.
  // Centralised so the route-list, DNS resolver and reachability probe are
  // wired up once instead of duplicated at each call-site.
  const runHealthCheck = createSelfCheckRunner({ config, store, tcpMgr, udpMgr, wireguard });

  // 6. Management API
  const apiApp = createApiServer({
    bindIp: config.tunnelIp,
    port: config.apiPort,
    expectedToken: config.gatewayToken,
    routerFactories: {
      '/api': () => {
        const mergeRouter = require('express').Router();
        mergeRouter.use(createConfigChangedRouter({ poller }));
        mergeRouter.use(createWolRouter({
          configStore: store,
          sendMagicPacket,
          waitForReachable,
        }));
        mergeRouter.use(createStatusRouter({
          getSelfCheckResult: runHealthCheck,
        }));
        mergeRouter.use(createProbeRouter({
          lanProbeFn: async () => {
            if (!config.lanProbeTarget) return { skipped: true };
            const [host, port = 80] = config.lanProbeTarget.split(':');
            return tcpProbe(host, parseInt(port, 10));
          },
          tcpProbe: async (h, p) => (await tcpProbe(h, p)).reachable,
          isHostAllowed: makeHostGuard(defaultGatewayIp()),
        }));
        mergeRouter.use(createSelfUpdateRouter({ stateDir: config.stateDir }));
        mergeRouter.use(createLanScanRouter({ scanMgr, defaultGatewayIp }));
        mergeRouter.use(createFeaturesRouter({ featureMgr }));
        mergeRouter.use(createCamerasRouter({ featureMgr }));
        mergeRouter.use(createTranscodeRouter({ featureMgr }));
        mergeRouter.use(createStatusPageRouter({ getVpnStatus: () => vpnStatus }));
        return mergeRouter;
      },
    },
  });
  const apiServer = apiApp.listen(config.apiPort, config.tunnelIp, () => {
    logger.info({ bind: `${config.tunnelIp}:${config.apiPort}` }, 'Management API listening');
  });

  // 7. Initial config-poll NOW (servers are listening). Tolerate first-poll
  //    failures: gateway can start with empty route-table and fill it on next
  //    successful poll (exponential backoff handled by Poller).
  try {
    await poller._runOnce();
    logger.info('Initial config poll successful');
  } catch (err) {
    logger.warn({ err: err.message }, 'Initial config poll failed — gateway starting with empty route table; Poller will retry with backoff');
  }
  poller.start();

  // mDNS name of this host ("pi-keller.local") — reported only once it really
  // answers in the LAN (health/mdnsName.js); asked again every few minutes.
  const mdnsName = new MdnsNameProbe({ getInterface: () => _primaryLanIp(defaultGatewayIp()), logger });

  // 8. Heartbeat LAST — so if an earlier step throws, the ticker is never
  //    started and shutdown handler needn't defend against undefined ctx.hb.
  const hb = startHeartbeatTicker({
    serverUrl: config.serverUrl,
    apiToken: config.apiToken,
    intervalMs: config.heartbeatIntervalS * 1000,
    onResult: (r) => {
      try { hooks.onHeartbeat?.(r); } catch (err) { logger.warn({ err: err.message }, 'setup page: heartbeat result not applied'); }
      if (r && r.ok && r.rekey) rekey.signal('heartbeat');
    },
    getHealth: async () => {
      // reconcile=true: the heartbeat tick doubles as the self-heal driver —
      // a detected L4 listener deficit (bind failed, config hash unchanged →
      // 'change' never re-fires) triggers a re-apply of the route table.
      const health = await runHealthCheck({ reconcile: true });
      // Egress self-heal: re-apply egress routes each reconcile tick so a
      // transiently-failed bind (IP not yet present, port briefly taken) is
      // retried — parity with the L4 reconcile that runHealthCheck performs.
      await egressMgr.setRoutes(store.egressRoutes);
      // Near self-heal: re-apply keepalived/VIP/REDIRECT each reconcile tick so a
      // dead keepalived (crash/kill) is restarted — parity with the egress/L4 reconcile.
      // The NearManager churn-guard makes this cheap when unchanged + running.
      try { await nearMgr.apply(store.egressRoutes); } catch (_e) { /* best-effort, like getStatus */ }
      // Opportunistic hostname report — server populates peers.hostname for
      // internal DNS on every heartbeat. Sticky-admin is enforced server-side.
      health.hostname = os.hostname();
      // Gateway telemetry (versions, resources, LAN context) — stapled onto
      // every heartbeat; server persists the whole payload into
      // gateway_meta.last_health and the admin UI pulls what it needs.
      health.telemetry = collectTelemetry();
      // null until the name answers; an older server ignores the field
      try { health.telemetry.mdns_name = mdnsName.current(); } catch (_e) { health.telemetry.mdns_name = null; }
      health.telemetry.scan_egress_listeners = egressMgr.getStatus();
      try { health.telemetry.scan_egress_near = await nearMgr.getStatus(store.egressRoutes); } catch (_e) { /* best-effort */ }
      // Edge-Container: Zusammenfassung (null = kein Edge-Dienst); Abgleich läuft im eigenen 30-s-Takt
      health.telemetry.edge = edgeLink.telemetry();
      // Phase 3a: capabilities, Zustand je Funktion (Karte „Funktionen“), USV, RAM des Prozesses
      try { Object.assign(health.telemetry, featureMgr.telemetry()); } catch (_e) { /* best-effort */ }
      // edge-optional-caps: bestätigte optionale MQTT-Topics der Edge-Plugins (edge.optionalCapabilities) gelten (docs/edge.md);
      // edge-optional-lan: auch optionale tcp.lan / udp.port / udp.broadcast, UDP-Broadcast, 64 TCP-Verbindungen je Edge-Teil
      if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('edge-optional-caps', 'edge-optional-lan');
      // Zertifikat der VPN-Namen: nur Fingerabdruck und Ablauf (null = keins gespeichert), nie der Schlüssel
      try {
        health.telemetry.vpn_cert = vpnCert.telemetry();
        // vpn-cert-devices: holt bei vpn_cert.server_host, nimmt das Wildcard des Geräte-Bereichs (*.geraete.<zone>)
        if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('vpn-cert', 'vpn-cert-devices');
      } catch (_e) { /* best-effort */ }
      // MQTT-TLS mit dem Gerätezertifikat: { enabled, state, host, tunnel } und Port 8884
      // { enabled, port, state, tunnel } – nur, wo dieser Container den Broker schreibt
      try {
        if (brokerMqtt && brokerMqtt.vpnCertSupported()) {
          // fingerprint_port: zweiter Port 8884 mit dem selbst erzeugten neben dem Gerätezertifikat
          health.telemetry.mqtt_tls = { vpn_cert: brokerMqtt.vpnTelemetry(), fingerprint_port: brokerMqtt.fingerprintPortTelemetry() };
          if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('mqtt-vpn-cert', 'mqtt-fingerprint-port');
        }
      } catch (_e) { /* best-effort */ }
      // Statusseite im Heimnetz (docs/setup-page.md): an/aus und Zustand
      try {
        if (hooks.telemetry) {
          health.telemetry.setup_page = hooks.telemetry();
          // HTTPS aus dem VPN: { enabled, state, host, port, sessions } – nie Ticket oder Cookie
          if (vpnStatus) {
            health.telemetry.setup_page.vpn_https = vpnStatus.telemetry();
            if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('setup-page-vpn');
          }
          // Capability nur, wenn die Seite wirklich läuft (GC_SETUP_PAGE=off: nicht schaltbar)
          if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('setup-page');
        }
      } catch (_e) { /* best-effort */ }
      // Notleitung: Zustand (nie Adressen), Selbsttest mit Grund, Fähigkeit nur, wenn der Selbsttest bestanden ist
      try {
        health.telemetry.uplink = uplinkMgr.telemetry();
        health.telemetry.platformCheck = { ...(health.telemetry.platformCheck || {}), ...uplinkMgr.platformCheck() };
        if (uplinkMgr.capable() && Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('failover-uplink');
      } catch (_e) { /* best-effort */ }
      // Selbsttest „Was dieses Gateway kann“: routing, vip, dhcp, dhcpServers (nie Adressen) und der Lauf;
      // `platform-check`: dieses Gateway meldet die Bausteine und kennt „Erneut prüfen“
      try {
        health.telemetry.platformCheck = { ...(health.telemetry.platformCheck || {}), ...platformCheck.platformCheck() };
        health.telemetry.platformCheckRun = platformCheck.telemetry();
        if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('platform-check');
      } catch (_e) { /* best-effort */ }
      // DHCP-Rolle: Zustand des Dienstes dhcp, Wächter, Leases (Anzahl), feste Adresse; `dhcp`: dieses Gateway
      // kann die Rolle übernehmen (ob die Plattform es kann, sagen platformCheck.dhcp und .address)
      try {
        health.telemetry.dhcp = dhcpMgr.telemetry();
        // `dhcp-ha`: dieses Gateway kennt den Ausfallschutz (zwei Gateways teilen sich die Adressvergabe);
        // ob es hier geht, sagt platformCheck.dhcpHa
        if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('dhcp', 'dhcp-ha');
      } catch (_e) { /* best-effort */ }
      // Haus-Failover: Rolle (master/backup), Weg (lan/lte), Topf „Geräte“ (nie Adressen); `house-failover`: dieses
      // Gateway kennt die Funktion (ob die Plattform es kann, sagen platformCheck.routing und .vip)
      try {
        health.telemetry.house = houseMgr.telemetry();
        if (health.telemetry.uplink && health.telemetry.uplink.bytes) Object.assign(health.telemetry.uplink.bytes, houseMgr.bytes());
        // `house-lb`: kennt die Lastverteilung mit zwei Router-Adressen (Schritt 6, features.house.b)
        if (Array.isArray(health.telemetry.capabilities)) health.telemetry.capabilities.push('house-failover', 'house-lb');
      } catch (_e) { /* best-effort */ }
      // Schlüssel erneuern: config_writable (echte Schreibprobe) und Fähigkeit „rekey“
      try { rekey.telemetry(health.telemetry); } catch (_e) { /* best-effort */ }
      health.config_hash = store.currentHash || null;
      return health;
    },
  });

  return { config, poller, httpProxyServer, apiServer, tcpMgr, udpMgr, egressMgr, nearMgr, hb, edgeLink, featureMgr, vpnCert, vpnStatus, rekey, uplinkMgr, platformCheck, dhcpMgr, houseMgr };
}

module.exports = { bootstrap };
