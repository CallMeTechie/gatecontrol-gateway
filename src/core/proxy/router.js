'use strict';

const { normalizeFingerprint } = require('./tlsPin');
const logger = require('../logger');

// Pfad-Routen (docs/feature-con10er-integration.md, 5.3): höchstens so viele je Domain
const MAX_PATHS = 32;
const TARGET_HOST_RE = /^[a-zA-Z0-9._-]{1,253}$|^\[?[0-9a-fA-F:.]+\]?$/;

/**
 * `paths` eines HTTP-Eintrags prüfen und normalisieren: Präfix beginnt mit `/`,
 * ohne `..`, ohne abschließenden `/` (außer `/` selbst), eindeutig; Ziel mit
 * gültigem Host und Port. Ungültige Einträge fallen weg (laut im Log). Sortiert
 * nach Präfixlänge absteigend – der erste Treffer ist der längste.
 */
function normalizePaths(raw, ctx = {}) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const p of raw.slice(0, MAX_PATHS)) {
    const prefixRaw = p && typeof p.prefix === 'string' ? p.prefix : '';
    const prefix = prefixRaw.length > 1 ? prefixRaw.replace(/\/+$/, '') : prefixRaw;
    const host = p && typeof p.target_host === 'string' ? p.target_host.trim() : '';
    const port = p ? Number(p.target_port) : NaN;
    const valid = prefix.startsWith('/') && !prefix.split('/').includes('..') && !/[?#\s]/.test(prefix)
      && TARGET_HOST_RE.test(host) && Number.isInteger(port) && port >= 1 && port <= 65535;
    if (!valid || seen.has(prefix)) {
      logger.warn({ routeId: ctx.routeId, domain: ctx.domain, prefix: prefixRaw }, 'Invalid or duplicate path route — ignored');
      continue;
    }
    seen.add(prefix);
    out.push({ prefix, host: host.replace(/^\[|\]$/g, ''), port, stripPrefix: p.strip_prefix === true });
  }
  if (raw.length > MAX_PATHS) logger.warn({ routeId: ctx.routeId, domain: ctx.domain, count: raw.length }, `More than ${MAX_PATHS} path routes — rest ignored`);
  return out.sort((a, b) => b.prefix.length - a.prefix.length);
}

/** Passt `prefix` an der Segmentgrenze auf `pathname`? `/api` passt auf `/api` und `/api/x`, nicht auf `/apix`. */
function prefixMatches(prefix, pathname) {
  if (prefix === '/') return true;
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

/**
 * Ziel für eine Anfrage-URL wählen: längster passender Präfix, sonst das
 * Standardziel. → { host, port, prefix|null, stripPrefix, url } – `url` ist die
 * weiterzuleitende URL (mit `strip_prefix` ohne den Präfix, mindestens `/`).
 */
function selectTarget(entry, url = '/') {
  const raw = typeof url === 'string' && url ? url : '/';
  const q = raw.search(/[?#]/);
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const rest = q === -1 ? '' : raw.slice(q);
  for (const p of (entry && entry.paths) || []) {
    if (!prefixMatches(p.prefix, pathname)) continue;
    let outUrl = raw;
    if (p.stripPrefix && p.prefix !== '/') {
      const stripped = pathname.slice(p.prefix.length);
      outUrl = (stripped.startsWith('/') ? stripped : '/' + stripped) + rest;
    }
    return { host: p.host, port: p.port, prefix: p.prefix, stripPrefix: p.stripPrefix, url: outUrl };
  }
  return { host: entry.host, port: entry.port, prefix: null, stripPrefix: false, url: raw };
}

class Router {
  constructor() {
    this._map = new Map();
  }

  /**
   * Atomic swap of the routing table. Existing in-flight requests use the old
   * map via their closure; new requests get the new map.
   */
  setRoutes(httpRoutes) {
    const next = new Map();
    for (const route of httpRoutes) {
      // Per-route certificate pin for HTTPS LAN backends. The server sends the
      // SHA-256 of the backend's leaf certificate as bare lowercase hex, or
      // omits the field. Present-but-unusable is NOT the same as absent: it
      // means the operator asked for pinning and we cannot honour it, so the
      // route is marked broken and the proxy refuses it (fail closed) instead
      // of silently downgrading to "verify nothing".
      const rawFingerprint = route.backend_tls_fingerprint;
      const configured = rawFingerprint !== undefined && rawFingerprint !== null && rawFingerprint !== '';
      const fingerprint = configured ? normalizeFingerprint(rawFingerprint) : null;
      const backendHttps = !!route.backend_https;
      if (configured && !backendHttps) {
        // Nothing to pin on a cleartext hop, so the pin is inert rather than
        // broken. Not a hard failure: this only happens when a route was
        // switched back to http:// while the stored fingerprint lingered, and
        // refusing would break a route the operator just asked for in plain
        // HTTP without protecting anything. Loud enough to be noticed instead.
        logger.warn(
          { routeId: route.id, domain: route.domain },
          'backend_tls_fingerprint set on a plain-http route — pin has no effect; set backend_https to enable it'
        );
      } else if (configured && !fingerprint) {
        logger.error(
          { routeId: route.id, domain: route.domain },
          'Route carries an unusable backend_tls_fingerprint (expected 64 hex chars) — refusing to proxy this route'
        );
      }
      const paths = normalizePaths(route.paths, { routeId: route.id, domain: route.domain });
      next.set(route.domain, {
        host: route.target_lan_host,
        port: route.target_lan_port,
        // LAN-side scheme. true = https://. Without a pin, certificate
        // verification stays off (self-signed is the LAN default — DSM on
        // :5001, router admin panels, etc). Omitted / falsy = http://.
        backendHttps,
        wolMac: route.wol_enabled ? (route.wol_mac || null) : null,
        routeId: route.id,
        backendTlsFingerprint: fingerprint,
        // Only an HTTPS route can be broken by an unusable pin; on a plain-http
        // route there is no TLS to verify, so the route still serves (warned above).
        backendTlsPinInvalid: backendHttps && configured && !fingerprint,
        // Pfad-Routen (Container-Profil, 5.3): nur wenn vorhanden – sonst ist der Eintrag wie bisher
        ...(paths.length ? { paths } : {}),
      });
    }
    this._map = next;
  }

  resolve(domain) {
    return this._map.get(domain) || null;
  }
}

module.exports = { Router, selectTarget, prefixMatches, normalizePaths, MAX_PATHS };
