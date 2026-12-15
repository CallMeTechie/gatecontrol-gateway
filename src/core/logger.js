'use strict';

const pino = require('pino');

const level = process.env.LOG_LEVEL || 'info';

// Geheimnisse nie ins Log: WireGuard-Schlüssel (config.wg.privateKey/presharedKey,
// gateway.env-Felder WG_PRIVATE_KEY/WG_PRESHARED_KEY), der beim Koppeln geholte
// envContent (enthält beide) und private TLS-Schlüssel (key_pem); die Tokens
// des Gateways (apiToken/gatewayToken, GC_API_TOKEN/GC_GATEWAY_TOKEN) – auch
// beim Schlüssel erneuern (docs/key-rotation.md) kommen alle neu in envContent.
const SECRET_KEYS = [
  'password', 'token', 'api_token', 'push_token', 'authorization',
  'privateKey', 'presharedKey', 'private_key', 'preshared_key',
  'WG_PRIVATE_KEY', 'WG_PRESHARED_KEY', 'envContent', 'key_pem',
  'apiToken', 'gatewayToken', 'GC_API_TOKEN', 'GC_GATEWAY_TOKEN',
];
const WG_KEYS = ['privateKey', 'presharedKey'];

const redactPaths = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => `*.${k}`),
  // ganze Konfiguration geloggt: { config: { wg: { privateKey } } }
  ...WG_KEYS.map((k) => `*.wg.${k}`),
  // Anfrage-Header (z. B. axios-Fehler mit config.headers.Authorization)
  '*.headers.Authorization', '*.headers.authorization',
];

const logger = pino({
  level,
  base: { service: process.env.GC_LOG_SERVICE || 'gatecontrol-gateway' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: redactPaths,
});

module.exports = logger;
module.exports.redactPaths = redactPaths;
