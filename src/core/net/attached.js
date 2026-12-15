'use strict';

// Angehängte Netze des Containers (docs/feature-con10er-integration.md, 5.2 und 6.4).
//
// CON10ER hängt das Container-Gateway nachträglich an Projektnetze an, deshalb
// wird die Liste der Schnittstellen nie dauerhaft gemerkt: höchstens CACHE_MS
// alt, danach frisch aus os.networkInterfaces(). Den Namen eines Docker-Netzes
// kennt der Container ohne Docker-Socket nur über den eingebauten Resolver
// (127.0.0.11): der PTR-Eintrag einer eigenen Adresse lautet
// `<container>.<netz>.` (Spike, tests/live/container-profile-spike.sh).

const os = require('node:os');
const dns = require('node:dns');

const CACHE_MS = 5_000;
const PTR_TIMEOUT_MS = 1_500;

/** `<container>.<netz>.` → `<netz>` (Containernamen ohne Punkt, wie CON10ER sie vergibt). */
function networkFromPtr(name) {
  if (typeof name !== 'string') return null;
  const n = name.replace(/\.$/, '');
  const dot = n.indexOf('.');
  if (dot <= 0 || dot === n.length - 1) return null;
  return n.slice(dot + 1);
}

// dns.reverse() liefert gegen den Docker-Resolver eine leere Liste (Spike/Image-Test);
// die PTR-Abfrage auf den in-addr.arpa-Namen dagegen den Eintrag.
function defaultReverse(ip) {
  const arpa = ip.split('.').reverse().join('.') + '.in-addr.arpa';
  const resolver = new dns.promises.Resolver({ timeout: PTR_TIMEOUT_MS, tries: 1 });
  return resolver.resolvePtr(arpa).catch(() => []);
}

/**
 * @param {{ interfaces?: () => object, reverse?: (ip: string) => Promise<string[]>,
 *   cacheMs?: number, excludeIfaces?: string[], now?: () => number }} [opts]
 * @returns {{ list: () => Promise<Array<{iface: string, address: string, family: 4|6, prefix: number, cidr: string, network: string|null}>>, invalidate: () => void }}
 */
function createAttachedNetworks(opts = {}) {
  const interfaces = opts.interfaces || os.networkInterfaces;
  const reverse = opts.reverse || defaultReverse;
  const cacheMs = Math.min(opts.cacheMs ?? CACHE_MS, CACHE_MS);
  const exclude = new Set(opts.excludeIfaces || []);
  const now = opts.now || Date.now;
  let cached = null;
  let cachedAt = 0;
  let inflight = null;

  async function read() {
    const out = [];
    for (const [iface, list] of Object.entries(interfaces() || {})) {
      if (exclude.has(iface)) continue;
      for (const a of list || []) {
        if (!a || a.internal || !a.cidr) continue;
        const family = a.family === 'IPv6' || a.family === 6 ? 6 : 4;
        if (family === 6 && /^fe80:/i.test(a.address)) continue; // Link-Local: kein Zielnetz
        out.push({ iface, address: a.address, family, prefix: Number(a.cidr.split('/')[1]), cidr: a.cidr, network: null });
      }
    }
    await Promise.all(out.filter((e) => e.family === 4).map(async (e) => {
      try { e.network = networkFromPtr((await reverse(e.address))[0]); } catch (_e) { e.network = null; }
    }));
    // IPv6 derselben Schnittstelle trägt den Namen des IPv4-Eintrags
    for (const e of out) if (!e.network) e.network = (out.find((o) => o.iface === e.iface && o.network) || {}).network || null;
    return out;
  }

  return {
    async list() {
      if (cached && now() - cachedAt < cacheMs) return cached;
      if (!inflight) {
        inflight = read().then((v) => { cached = v; cachedAt = now(); return v; }).finally(() => { inflight = null; });
      }
      return inflight;
    },
    invalidate() { cached = null; },
  };
}

/** Namen der angehängten Netze (Herzschlag `networks`), sortiert, ohne Doppelte. */
async function networkNames(attached) {
  const list = await attached.list();
  return [...new Set(list.map((e) => e.network).filter(Boolean))].sort();
}

/** Eigene IPv4-Adresse im Netz `name` (Modus local: `local_address`) oder null. */
async function addressIn(attached, name) {
  const e = (await attached.list()).find((x) => x.family === 4 && x.network === name);
  return e ? e.address : null;
}

module.exports = { createAttachedNetworks, networkFromPtr, networkNames, addressIn, CACHE_MS };
