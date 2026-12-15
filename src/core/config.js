'use strict';

const fs = require('node:fs');
const { z } = require('zod');

// Profile (docs/feature-con10er-integration.md, Abschnitt 7): home = Home-Gateway
// mit allen Heimnetz-Modulen (Standard), container = nur der Kern (CON10ER).
const PROFILES = Object.freeze(['home', 'container']);
// Wie GateControl das Gateway erreicht (Abschnitt 6): tunnel = WireGuard,
// direct = mTLS auf GC_DIRECT_PORT, local = Klartext im Netz con10er-gc.
const TRANSPORTS = Object.freeze(['tunnel', 'direct', 'local']);
const DEFAULT_DIRECT_PORT = 8443;
const DEFAULT_LOCAL_NETWORK = 'con10er-gc';

const ConfigSchema = z.object({
  GC_SERVER_URL: z.string().url(),
  GC_API_TOKEN: z.string().regex(/^gc_gw_[a-f0-9]{64}$/, 'GC_API_TOKEN must be gc_gw_<64-hex>'),
  GC_GATEWAY_TOKEN: z.string().regex(/^[a-f0-9]{64}$/, 'GC_GATEWAY_TOKEN must be 64-hex'),
  GC_TUNNEL_IP: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/, 'GC_TUNNEL_IP must be IPv4'),
  GC_PROXY_PORT: z.coerce.number().int().min(1024).max(65535).default(8080),
  GC_API_PORT: z.coerce.number().int().min(1024).max(65535).default(9876),
  GC_HEARTBEAT_INTERVAL_S: z.coerce.number().int().min(5).max(600).default(30),
  GC_POLL_INTERVAL_S: z.coerce.number().int().min(30).max(3600).default(300),
  GC_LAN_PROBE_TARGET: z.string().optional(),
  GC_DISCOVERY_MAX_PREFIX: z.coerce.number().int().min(8).max(32).default(22),
  GC_DISCOVERY_TIMEOUT_MS: z.coerce.number().int().min(5000).max(300000).default(45000),
  GC_DISCOVERY_CONCURRENCY: z.coerce.number().int().min(1).max(1024).default(128),
  WG_PRIVATE_KEY: z.string().min(1),
  WG_PUBLIC_KEY: z.string().min(1),
  WG_PRESHARED_KEY: z.string().optional(),  // Optional — server may or may not use PSK
  WG_ENDPOINT: z.string().min(1),
  WG_SERVER_PUBLIC_KEY: z.string().min(1),
  WG_ADDRESS: z.string().min(1),
  WG_DNS: z.string().optional(),
  // Default tunnel-only routing (NOT 0.0.0.0/0 — would break LAN access).
  // Format: CIDR or comma-separated list. Must include Server-Tunnel-IP-Subnet.
  WG_ALLOWED_IPS: z.string().default('10.8.0.0/24'),
});

// Container-Profil: die Felder des Modus. Bei tunnel gilt zusätzlich das volle
// Schema oben (Tunnel-IP und WireGuard-Schlüssel); direct und local kommen ohne
// WireGuard-Werte (Abschnitt 4.3, Kopplung).
const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ContainerSchema = z.object({
  GC_TRANSPORT: z.enum(TRANSPORTS).default('tunnel'),
  GC_DIRECT_PORT: z.coerce.number().int().min(1024).max(65535).default(DEFAULT_DIRECT_PORT),
  GC_LOCAL_NETWORK: z.string().regex(NETWORK_NAME_RE, 'GC_LOCAL_NETWORK must be a Docker network name').default(DEFAULT_LOCAL_NETWORK),
  // §10.5: host:port[,host:port…], höchstens 4 (Prüfung in parseAllowTargets)
  GC_ALLOW_TARGETS: z.string().optional(),
  GC_LOCAL_ADDRESS: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/, 'GC_LOCAL_ADDRESS must be IPv4').optional(),
});
const ServerSchema = ConfigSchema.pick({
  GC_SERVER_URL: true, GC_API_TOKEN: true, GC_GATEWAY_TOKEN: true, GC_PROXY_PORT: true, GC_API_PORT: true,
  GC_HEARTBEAT_INTERVAL_S: true, GC_POLL_INTERVAL_S: true, GC_LAN_PROBE_TARGET: true,
  GC_DISCOVERY_MAX_PREFIX: true, GC_DISCOVERY_TIMEOUT_MS: true, GC_DISCOVERY_CONCURRENCY: true,
});

/**
 * Profil wählen: GC_PROFILE aus der Umgebung des Prozesses (das Container-Image
 * setzt es), sonst aus der gateway.env, sonst home. Ein unbekannter Wert ist ein
 * Fehler – lieber nicht starten als mit dem falschen Profil.
 */
function resolveProfile(env = process.env, fileKv = {}) {
  const raw = String(env.GC_PROFILE || fileKv.GC_PROFILE || 'home').trim().toLowerCase();
  if (!PROFILES.includes(raw)) throw new Error(`GC_PROFILE must be one of ${PROFILES.join('|')} (got ${JSON.stringify(raw)})`);
  return raw;
}

function parseEnvFile(contents) {
  const out = {};
  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function loadConfig(path) {
  return parseConfig(fs.readFileSync(path, 'utf8'));
}

/**
 * Inhalt einer gateway.env prüfen und in die Konfiguration übersetzen (wirft bei ungültigem Inhalt).
 * `opts.env`: Umgebung für GC_PROFILE/GC_TRANSPORT (Standard process.env; Tests).
 */
function parseConfig(raw, opts = {}) {
  const env = opts.env || process.env;
  const kv = parseEnvFile(raw);
  const profile = resolveProfile(env, kv);
  if (profile === 'container') return parseContainerConfig(kv, env);
  return { ...parseTunnelConfig(kv), profile, transport: 'tunnel' };
}

function parseContainerConfig(kv, env) {
  // Werte der gateway.env gelten vor denen des Prozesses (CON10ER schreibt sie beim Koppeln)
  const pick = (k) => (kv[k] !== undefined ? kv[k] : env[k]);
  const c = ContainerSchema.parse({
    GC_TRANSPORT: pick('GC_TRANSPORT'),
    GC_DIRECT_PORT: pick('GC_DIRECT_PORT'),
    GC_LOCAL_NETWORK: pick('GC_LOCAL_NETWORK'),
    GC_LOCAL_ADDRESS: pick('GC_LOCAL_ADDRESS'),
    GC_ALLOW_TARGETS: pick('GC_ALLOW_TARGETS'),
  });
  const extra = {
    profile: 'container',
    transport: c.GC_TRANSPORT,
    directPort: c.GC_DIRECT_PORT,
    localNetwork: c.GC_LOCAL_NETWORK,
    localAddress: c.GC_LOCAL_ADDRESS || null,
    allowTargets: parseAllowTargets(c.GC_ALLOW_TARGETS),
    gatewayName: kv.GC_GATEWAY_NAME || null,
  };
  if (c.GC_TRANSPORT === 'tunnel') {
    const t = parseTunnelConfig(kv);
    // Kein DNS aus WireGuard: im Container löst Docker (127.0.0.11) die Ziele auf,
    // wg-quick würde resolv.conf überschreiben (und braucht dafür Schreibrechte)
    t.wg.dns = null;
    return { ...t, ...extra };
  }
  const parsed = ServerSchema.parse(kv);
  return { ...baseFields(parsed), tunnelIp: null, wg: null, ...extra };
}

const MAX_ALLOW_TARGETS = 4;
const ALLOW_HOST_RE = /^[a-zA-Z0-9._-]{1,253}$/;

/**
 * GC_ALLOW_TARGETS (§10.5): kommagetrennte Liste `host:port`, höchstens 4.
 * Ungültig → Fehler (lieber nicht starten als eine unklare Freigabe).
 */
function parseAllowTargets(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [];
  const items = String(raw).split(',').map((x) => x.trim()).filter(Boolean);
  if (items.length > MAX_ALLOW_TARGETS) throw new Error(`GC_ALLOW_TARGETS: at most ${MAX_ALLOW_TARGETS} entries`);
  return items.map((item) => {
    const i = item.lastIndexOf(':');
    const host = i > 0 ? item.slice(0, i) : '';
    const port = i > 0 ? Number(item.slice(i + 1)) : NaN;
    if (!ALLOW_HOST_RE.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`GC_ALLOW_TARGETS: invalid entry ${JSON.stringify(item)} (expected host:port)`);
    }
    return { host: host.toLowerCase(), port };
  });
}

function baseFields(parsed) {
  return {
    serverUrl: parsed.GC_SERVER_URL,
    apiToken: parsed.GC_API_TOKEN,
    gatewayToken: parsed.GC_GATEWAY_TOKEN,
    proxyPort: parsed.GC_PROXY_PORT,
    apiPort: parsed.GC_API_PORT,
    heartbeatIntervalS: parsed.GC_HEARTBEAT_INTERVAL_S,
    pollIntervalS: parsed.GC_POLL_INTERVAL_S,
    lanProbeTarget: parsed.GC_LAN_PROBE_TARGET || null,
    discoveryMaxPrefix: parsed.GC_DISCOVERY_MAX_PREFIX,
    discoveryTimeoutMs: parsed.GC_DISCOVERY_TIMEOUT_MS,
    discoveryConcurrency: parsed.GC_DISCOVERY_CONCURRENCY,
    stateDir: process.env.GATEWAY_STATE_DIR || '/state',
  };
}

function parseTunnelConfig(kv) {
  const parsed = ConfigSchema.parse(kv);

  if (!isTunnelIpValid(parsed.GC_TUNNEL_IP)) {
    throw new Error(`GC_TUNNEL_IP cannot be 0.0.0.0 (binding to all interfaces is forbidden)`);
  }

  return {
    ...baseFields(parsed),
    tunnelIp: parsed.GC_TUNNEL_IP,
    wg: {
      privateKey: parsed.WG_PRIVATE_KEY,
      publicKey: parsed.WG_PUBLIC_KEY,
      presharedKey: parsed.WG_PRESHARED_KEY || null,
      endpoint: parsed.WG_ENDPOINT,
      serverPublicKey: parsed.WG_SERVER_PUBLIC_KEY,
      address: parsed.WG_ADDRESS,
      dns: parsed.WG_DNS || null,
      allowedIps: parsed.WG_ALLOWED_IPS,
    },
  };
}

function isRfc1918(ip) {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some(o => Number.isNaN(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

function isTunnelIpValid(ip) {
  return ip !== '0.0.0.0' && /^\d+\.\d+\.\d+\.\d+$/.test(ip);
}

module.exports = {
  loadConfig, parseConfig, parseEnvFile, isRfc1918, isTunnelIpValid, resolveProfile, parseAllowTargets,
  PROFILES, TRANSPORTS, DEFAULT_DIRECT_PORT, DEFAULT_LOCAL_NETWORK,
};
