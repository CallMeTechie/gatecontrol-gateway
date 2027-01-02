'use strict';

// Hält die Funktionen des Gateways zusammen: Netzwerk-Wächter,
// Internetqualität, Anwesenheit, USV (Phase 3a), DNS-Filter, Zwischenspeicher
// und Zeitzone (Phase 3b), Drucken & Scannen, Funk, Lokale KI und Kameras (Phase 3c), Videos umwandeln, WLAN-Wächter. Schaltet sie nach `features` aus dem Config-Pull
// (fehlt es → alles aus) und liefert ihren Zustand für die Telemetrie. Alles
// läuft im Gateway-Prozess, Zustand in /state.

const { normalizeFeatures } = require('./config');
const { applyTimezone, timezoneTelemetry, validTimezone } = require('./timezone');
const { readJson, writeJson } = require('./persist');
const { normalizeDns } = require('../dns/config');
const { normalizeInternalDns } = require('../dns/vpnNames');
const { DnsFilter } = require('../dns/dns');
const { HomeProof } = require('../homeproof/homeproof');
const { HomeCache } = require('../cache/cache');
const { PrintService } = require('../print/print');
const { RadioService } = require('../radio/radio');
const { AiService } = require('../ai/ai');
const { CameraService } = require('../cameras/cameras');
const { TranscodeService } = require('../transcode/transcode');
const { makeReporter } = require('./reporter');
const { NetWatch } = require('../netwatch/netwatch');
const { createScanner } = require('../netwatch/scanner');
const { makeOuiLookup } = require('../netwatch/oui');
const { Presence } = require('../presence/presence');
const { InetQuality } = require('../inetq/inetq');
const { UpsMonitor } = require('../ups/nut');
const { WlanGuard } = require('../wlanguard/wlanguard');
const { SensorLink } = require('../wlanguard/sensorlink');
const { readHostProfile } = require('../radio/radio');
const { RemoteSsh } = require('../ssh/remoteSsh');
const { createPinger } = require('../inetq/probe');
const { lanSubnets, isPrivateIpv4 } = require('../discovery/lanInterfaces');
const { localIpForSubnet } = require('../discovery/scanEngine');
const logger = require('../logger');

// print-convert: PDF für Drucker ohne PDF im Gateway umwandeln (docs/print.md „Umwandeln“)
// print-ocr / print-office / print-media: Texterkennung, Office-Dateien, Papier und Fach (docs/print.md)
// radio-stacks: Funk mit zigbee2mqtt, Thread Border Router und Schlüsseln verschlüsselter Sensoren (docs/radio.md)
// radio-stick-assign: Funksticks von Hand Zigbee/Thread/„nicht verwenden“ zuordnen (features.radio.sticks, docs/radio.md)
// radio-touchlink: Lampen per Touchlink suchen, blinken lassen, zurücksetzen (/api/radio/zigbee/touchlink/*, docs/radio.md)
// radio-firmware: Firmware des deCONZ-Funkmoduls aktualisieren, Sicherung des Zigbee-Netzes (/api/radio/zigbee/firmware/*, docs/radio.md)
// radio-diag: Zigbee-Diagnose – Note, Befunde, Geräteverlauf, Pi-Prüfungen, WLAN der Umgebung, Zeitleiste (/api/radio/zigbee/diag, …/events, docs/radio.md)
// radio-channel: Kanalvorschlag und geführter Kanalwechsel mit deCONZ (/api/radio/zigbee/channel/*, docs/radio.md)
// radio-netmap: Netzwerkkarte mit zigbee2mqtt auf Knopfdruck (/api/radio/zigbee/netmap, docs/radio.md)
// radio-alexa (nur gemeldet, wo es geht – Pi-Image): „Für Amazon Alexa freigeben“, deCONZ/Phoscon auf Port 80 (features.radio.alexa, docs/radio.md)
// ipv6-lan: Heimnetz ohne IPv4 – meldet lan_ip6/lan_subnets6 (ULA), USV-Server auch unter einer privaten IPv6-Adresse
// dns-vpn-names: der DNS-Filter behandelt die Zonen der VPN-Gerätenamen gesondert (features.internal_dns, docs/dns-cache.md)
// transcode: Videos per Grafik-Hardware in H.264 8 Bit umwandeln, Dienst umwandeln (features.transcode, docs/transcode.md)
// cache-withdraw: Zwischenspeicher löscht vom Server zurückgezogene Blobs sofort; POST /api/cache/sync auch während eines Laufs (202, bricht den Download ab und gleicht neu ab; docs/dns-cache.md)
// speed-volume: Speedtests halten features.inetq.speedVolume ein (Tagesbudget im State-Verzeichnis, Deckel je Richtung)
// home-proof: Empfänger für den Nachweis „zu Hause, an diesem Gerät“, offen nur auf Anforderung des Servers (POST /api/home-proof/open, docs/home-proof.md)
// wlanguard: WLAN-Wächter Stufe 1, Ausfall-Wächter für die gewählten Geräte (features.wlanguard, docs/wlanguard.md)
// ssh-remote (nur gemeldet, wo das Gateway es anwenden kann: Pi-Image mit gatecontrol-ssh.path, Proxmox-LXC nativ):
//   „Fernwartung per SSH“ mit dem GateControl-Schlüssel (features.ssh, telemetry.features.ssh, docs/deployment/raspberry-pi.md)
// wlanguard-sensor (nur gemeldet, solange ein USB-WLAN-Stick erkannt bzw. der Funk-Sensor eingeschaltet ist):
//   Stufe 2, Funk-Sensor „wlanwache“ (features.wlanguard.sensor, telemetry.features.wlanguard.sensor)
const CAPABILITIES = Object.freeze(['netwatch', 'inetq', 'presence', 'ups', 'dns', 'cache', 'storage', 'timezone', 'print', 'print-convert', 'print-ocr', 'print-office', 'print-media', 'radio', 'radio-stacks', 'radio-stick-assign', 'radio-touchlink', 'radio-firmware', 'radio-diag', 'radio-channel', 'radio-netmap', 'ai', 'cameras', 'ipv6-lan', 'speed-volume', 'dns-vpn-names', 'udp-routes', 'z2m-thermostat-ext', 'radio-contacts', 'transcode', 'cache-withdraw', 'wlanguard', 'dns-grants', 'home-proof']);
// DNS-Einstellung und Zeitzone überstehen den Neustart: Zeigt der Router auch
// den Gateway-Host auf den Filter, braucht schon der erste Config-Pull ihn.
const BOOT_FILE = 'features-boot.json';
const noop = { apply: async () => {}, stop() {}, telemetry: () => null, featureTelemetry: () => ({ enabled: false }) };
const noopPrint = { ...noop, requestSearch: () => 'disabled', requestJobs: () => 'disabled', requestScan: () => 'disabled', cancelScan: () => 'disabled' };
const noopRadio = { ...noop, requestPair: async () => 'disabled', requestUnlock: async () => 'disabled', requestRetry: async () => 'disabled', requestRemove: async () => 'disabled', requestSet: async () => 'disabled',
  requestThreadForm: async () => 'disabled', requestThreadJoin: async () => 'disabled', requestThreadDataset: async () => ({ outcome: 'disabled' }), attachMqtt() {}, status: async () => null,
  requestTouchlink: async () => 'disabled', requestFirmwareUpdate: async () => 'disabled' };
const noopCameras = { ...noop, cfg: { enabled: false } };
const noopTranscode = { ...noop, cfg: { enabled: false } };
const noopWlan = { apply() {}, stop() {}, telemetry: () => ({ enabled: false }) };
const noopSensor = { apply() {}, stop() {}, telemetry: () => null, capable: () => false };
const noopProof = { stop() {}, open: async () => ({ error: 'disabled' }), featureTelemetry: () => ({ enabled: false }) };
const noopSsh = { apply() {}, stop() {}, telemetry: () => null, capable: () => false };
const noopAi = { ...noop, cfg: { enabled: false }, requestPull: () => 'disabled', cancelPull: () => 'disabled', removeModel: async () => 'disabled', canChat: () => 'disabled', status: async () => null };

/**
 * Ohne Freigaben auf Zeit: Welche Seite jemand erlaubt hat, gehört nicht auf die Platte, und vor dem ersten
 * Config-Pull kann die Uhr noch falsch gehen. Der Pull bringt sie mit ihrer Restzeit wieder.
 */
function bootDns(raw) {
  const copy = { ...raw };
  delete copy.grants;
  return copy;
}

/** Eigene private LAN-Subnetze mit der eigenen Adresse darin. */
function privateSubnets(defaultGatewayIp) {
  return lanSubnets(defaultGatewayIp())
    .filter((s) => isPrivateIpv4(s.cidr.split('/')[0]))
    .map((s) => ({ cidr: s.cidr, localIp: localIpForSubnet(s.cidr) }));
}

class FeatureManager {
  constructor({ netwatch, inetq, presence, ups, dns = noop, cache = noop, print = noopPrint, radio = noopRadio, ai = noopAi, cameras = noopCameras, transcode = noopTranscode, wlanguard = noopWlan, wlansensor = noopSensor, ssh = noopSsh, homeproof = noopProof, stateDir = null }) {
    Object.assign(this, { netwatch, inetq, presence, ups, dns, cache, print, radio, ai, cameras, transcode, wlanguard, wlansensor, ssh, homeproof, stateDir });
    this.features = normalizeFeatures(undefined);
    this.chain = Promise.resolve(); // DNS/Zwischenspeicher nacheinander anwenden
  }

  _serial(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch((err) => logger.warn({ err: err.message }, 'features: apply failed'));
    return this.chain;
  }

  _timezone(tz) {
    if (!applyTimezone(tz)) return;
    logger.info({ timezone: timezoneTelemetry().effective }, 'timezone changed');
    for (const x of [this.netwatch, this.inetq]) {
      if (typeof x.replan === 'function') try { x.replan(); } catch (_e) { /* best effort */ }
    }
  }

  /** Letzte DNS-Einstellung/Zeitzone vor dem ersten Config-Pull (nur Gateway-Start). */
  restoreBoot() {
    if (!this.stateDir) return this.chain;
    const b = readJson(this.stateDir, BOOT_FILE);
    if (!b) return this.chain;
    this._timezone(validTimezone(b.timezone));
    const dns = normalizeDns(b.dns);
    dns.vpnNames = normalizeInternalDns(b.internal_dns);
    if (!dns.enabled) return this.chain;
    logger.info('dns: starting with the last known configuration');
    return this._serial(() => this.dns.apply(dns));
  }

  /** Neue `features` aus dem Config-Pull anwenden (undefined = alter Server → alles aus). */
  apply(raw) {
    const f = normalizeFeatures(raw);
    this.features = f;
    this._timezone(f.timezone);
    this.netwatch.apply(f.netwatch);
    this.inetq.apply(f.inetq);
    this.presence.apply(f.presence);
    this.ups.apply(f.ups);
    this.wlanguard.apply(f.wlanguard);
    this.wlansensor.apply(f.wlanguard.sensor);
    // Fernwartung per SSH: nur mit `features` und eingeschaltet (fehlt es → GateControls Zeile geht wieder)
    try { this.ssh.apply(f.received && raw ? raw.ssh : undefined); } catch (e) { logger.warn({ err: e.message }, 'ssh: apply failed'); }
    if (this.stateDir) {
      const on = f.dns.enabled && raw && raw.dns;
      writeJson(this.stateDir, BOOT_FILE, { timezone: f.timezone, dns: on ? bootDns(raw.dns) : null, internal_dns: on && f.dns.vpnNames ? raw.internal_dns : null });
    }
    logger.info({
      netwatch: f.netwatch.enabled, portscan: f.netwatch.portscan, inetq: f.inetq.enabled,
      speedtest: f.inetq.speedtest, presence: f.presence.enabled, presenceMacs: f.presence.macs.length, ups: f.ups.enabled,
      dns: f.dns.enabled, dnsProfiles: f.dns.profiles.length, vpnNameZones: f.dns.vpnNames ? f.dns.vpnNames.domains.length : 0, vpnNamesForward: !!(f.dns.vpnNames && f.dns.vpnNames.forward), cache: f.cache.enabled, print: f.print.enabled,
      zigbee: f.radio.zigbee, zigbeeStack: f.radio.stack, alexa: f.radio.alexa, radioSticks: f.radio.sticks.length, ble: f.radio.ble, thread: f.radio.thread, ai: f.ai.enabled, aiSource: f.ai.source, cameras: f.cameras.enabled, cameraCount: f.cameras.cameras.length, transcode: f.transcode.enabled, wlanguard: f.wlanguard.enabled, wlanguardDevices: f.wlanguard.devices.length, timezone: f.timezone,
    }, 'features applied');
    return this._serial(async () => {
      await this.dns.apply(f.dns);
      await this.cache.apply(f.cache);
      await this.print.apply(f.print);
      await this.radio.apply(f.radio);
      await this.ai.apply(f.ai);
      await this.cameras.apply(f.cameras);
      await this.transcode.apply(f.transcode);
    });
  }

  stop() {
    for (const x of [this.netwatch, this.inetq, this.presence, this.ups, this.dns, this.cache, this.print, this.radio, this.ai, this.cameras, this.transcode, this.wlanguard, this.wlansensor, this.ssh, this.homeproof]) {
      try { x.stop(); } catch (_e) { /* best effort */ }
    }
  }

  /** Telemetrie-Teile: { capabilities, features, ups, dns, cache, timezone, process_mem } (Drucken: nur features.print, die Geräte gehen als eigener Bericht) */
  telemetry() {
    const mem = process.memoryUsage();
    const caps = this.wlansensor.capable() ? [...CAPABILITIES, 'wlanguard-sensor'] : [...CAPABILITIES];
    if (this.ssh.capable()) caps.push('ssh-remote');
    // radio-alexa: „Für Amazon Alexa freigeben“ (deCONZ auf Port 80, features.radio.alexa) – nur Pi-Image
    if (typeof this.radio.alexaCapable === 'function' && this.radio.alexaCapable()) caps.push('radio-alexa');
    const ssh = this.ssh.capable() ? this.ssh.telemetry() : null;
    return {
      capabilities: caps,
      features: {
        netwatch: this.netwatch.telemetry(),
        inetq: this.inetq.telemetry(),
        presence: this.presence.telemetry(),
        ups: this.ups.featureTelemetry(),
        dns: this.dns.featureTelemetry(),
        cache: this.cache.featureTelemetry(),
        print: this.print.featureTelemetry(),
        radio: this.radio.featureTelemetry(),
        ai: this.ai.featureTelemetry(),
        cameras: this.cameras.featureTelemetry(),
        transcode: this.transcode.featureTelemetry(),
        wlanguard: { ...this.wlanguard.telemetry(), sensor: this.wlansensor.telemetry() },
        homeproof: this.homeproof.featureTelemetry(),
        ...(ssh ? { ssh } : {}),
      },
      ups: this.ups.telemetry(),
      dns: this.dns.telemetry(),
      cache: this.cache.telemetry(),
      timezone: timezoneTelemetry(),
      process_mem: { rss: mem.rss, heapUsed: mem.heapUsed, external: mem.external, arrayBuffers: mem.arrayBuffers },
    };
  }
}

function createFeatureManager({ config, defaultGatewayIp }) {
  const reporter = makeReporter({ serverUrl: config.serverUrl, apiToken: config.apiToken });
  const scanner = createScanner();
  const getSubnets = () => privateSubnets(defaultGatewayIp);
  const netwatch = new NetWatch({
    scanner, oui: makeOuiLookup(), reporter, stateDir: config.stateDir, tunnelIp: config.tunnelIp,
    getSubnets, maxPrefix: config.discoveryMaxPrefix,
  });
  const presence = new Presence({
    scanner, reporter, getSubnets, maxPrefix: config.discoveryMaxPrefix,
    knownIp: (mac) => (netwatch.cfg.enabled ? netwatch.knownIp(mac) : null),
    ownSweep: () => !netwatch.cfg.enabled,
  });
  const inetq = new InetQuality({
    reporter, serverUrl: config.serverUrl, apiToken: config.apiToken, stateDir: config.stateDir,
    routerIp: defaultGatewayIp,
  });
  const ups = new UpsMonitor();
  const dns = new DnsFilter({
    reporter, stateDir: config.stateDir, serverUrl: config.serverUrl, routerIp: defaultGatewayIp, tunnelIp: config.tunnelIp,
    allowedIps: config.wg ? config.wg.allowedIps : '',
  });
  const cache = new HomeCache({
    reporter, serverUrl: config.serverUrl, apiToken: config.apiToken, stateDir: config.stateDir, tunnelIp: config.tunnelIp,
  });
  // Nachweis „zu Hause, an diesem Gerät“: lauscht nur, solange der Server eine Zahl erwartet; nie auf dem Port des Zwischenspeichers
  const homeproof = new HomeProof({
    reporter, stateDir: config.stateDir, tunnelIp: config.tunnelIp, routerIp: defaultGatewayIp,
    reservedPort: () => (cache.cfg.enabled ? cache.cfg.port : null),
  });
  const print = new PrintService({
    reporter, serverUrl: config.serverUrl, apiToken: config.apiToken, stateDir: config.stateDir, getSubnets,
  });
  const radio = new RadioService({ reporter, stateDir: config.stateDir, serverUrl: config.serverUrl, apiToken: config.apiToken });
  const ai = new AiService({ stateDir: config.stateDir, serverUrl: config.serverUrl, apiToken: config.apiToken });
  const cameras = new CameraService({
    reporter, serverUrl: config.serverUrl, apiToken: config.apiToken, stateDir: config.stateDir, getSubnets,
  });
  const transcode = new TranscodeService({ reporter, stateDir: config.stateDir });
  // WLAN-Wächter: dieselbe Nachbartabelle/ARP-Prüfung wie Anwesenheit, Ping wie die Internetqualität (NET_RAW)
  const wlanguard = new WlanGuard({ scanner, pinger: createPinger(), reporter, routerIp: defaultGatewayIp, stateDir: config.stateDir });
  // Funk-Sensor (Stufe 2): eigener Dienst wlanwache, hier nur Steuerdatei, Zustand und Bericht
  const wlansensor = new SensorLink({ reporter, stateDir: config.stateDir, hostProfile: readHostProfile(config.stateDir) });
  // Fernwartung per SSH: nur Wunsch und Zustand – anwenden tut gatecontrol-ssh auf dem Host (Pi) bzw. im LXC
  const ssh = new RemoteSsh({ stateDir: config.stateDir, hostProfile: readHostProfile(config.stateDir), tunnelIp: config.tunnelIp });
  return new FeatureManager({ netwatch, inetq, presence, ups, dns, cache, print, radio, ai, cameras, transcode, wlanguard, wlansensor, ssh, homeproof, stateDir: config.stateDir });
}

module.exports = { FeatureManager, createFeatureManager, privateSubnets, CAPABILITIES };
