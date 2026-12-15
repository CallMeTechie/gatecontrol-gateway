'use strict';

const express = require('express');
const { createAuthMiddleware } = require('./middleware/auth');

/**
 * Build the Express app for the management API. Hard-refuses 0.0.0.0 binding
 * (management API must only be reachable through the tunnel).
 */
/**
 * `publicRoutes(app)`: optionale Routen vor der Anmeldung (Container-Profil:
 * kurzer Status für den Docker-Healthcheck, nur von Loopback).
 */
function createApiServer({ bindIp, port, expectedToken, routerFactories = {}, publicRoutes = null }) {
  if (bindIp === '0.0.0.0' || bindIp === '::') {
    throw new Error(`Management API refuses to bind on ${bindIp} — must bind on tunnel-ip only`);
  }

  const app = express();
  app.disable('x-powered-by');
  // 16 KB für alles – außer /api/ai/chat (Lokale KI, eigener Parser mit 2 MB
  // nach der Anmeldung, src/api/routes/features.js)
  const json16 = express.json({ limit: '16kb' });
  app.use((req, res, next) => (req.path === '/api/ai/chat' ? next() : json16(req, res, next)));

  // Health endpoint — must be registered BEFORE the auth-guarded /api mount,
  // otherwise the auth middleware on /api/* rejects the probe with 401.
  // Used by Docker HEALTHCHECK (probes $GC_TUNNEL_IP, not 127.0.0.1, because
  // the API binds tunnel-IP-only).
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  if (typeof publicRoutes === 'function') publicRoutes(app);

  const auth = createAuthMiddleware({ expectedToken });

  // Mount routers from provided factories (config-changed, wol, status, etc.)
  for (const [mountPath, factory] of Object.entries(routerFactories)) {
    app.use(mountPath, auth, factory());
  }

  app._bindIp = bindIp;
  app._port = port;

  return app;
}

module.exports = { createApiServer };
