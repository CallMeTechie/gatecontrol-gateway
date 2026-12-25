'use strict';

// Note 0–100 und Befunde der Zigbee-Diagnose (docs/radio.md „Zigbee-Diagnose“ › „Befunde“).
// Reine Funktion: bekommt den gesammelten Stand, gibt Befunde (mit Code, Schwere, Geräten und
// Zahlen für den Text) und je Gerät Zustand + Gründe zurück. Texte und Empfehlungen macht der
// Server aus dem Code. Räume kennt nur das Smart-Home-Plugin: „Raum ohne Router“,
// „Kette läuft am Server“ und den Vergleich mit anderen Routern im selben Raum (Wandschalter
// oder schwache Funkverbindung?) macht der Server.
//
// Note = 100 − 15 je Befund „bad“ − 4 je „warn“ − 1 je „info“ (mindestens 0);
// ab 80 gut, ab 50 mäßig, darunter schlecht.

const { overlapping } = require('./channel');

const HOUR = 3600_000;
const ROUTER_GONE_MS = HOUR;
const BATTERY_GONE_MIN_MS = 25 * HOUR;
const FLAPS_WARN = 3;
const FLAPS_BAD = 6;
const BATTERY_LOW = 20;
const BATTERY_WITH_FLAPS = 30;
const NIGHTLY_DAYS = 4;            // an so vielen der letzten 7 Tage zur selben Stunde weg
const NIGHTLY_MIN = 30;            // „Wandschalter?“ erst, wenn die Ausfälle im Mittel so viele Minuten dauern
const LONG_MS = 10 * 60_000;       // ab so lange am Stück gilt ein Gerät als weg (tracker.js)
const RESTARTS_INFO = 2;
const RESTARTS_WARN = 3;
const RESTARTS_BAD = 5;
const WEIGHT = { bad: 15, warn: 4, info: 1 };
const RANK = { bad: 3, warn: 2, info: 1 };

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60) % 24)}:${pad(Math.round(min) % 60)}`;
const minuteOfDay = (ms) => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes(); };

/** Mittlere Uhrzeit (Minuten) auf dem Kreis – 23:50 und 00:10 ergeben 00:00, nicht 12:00. */
function circularMinute(list) {
  if (!list.length) return null;
  let x = 0; let y = 0;
  for (const m of list) { const a = (m / 1440) * 2 * Math.PI; x += Math.cos(a); y += Math.sin(a); }
  let a = Math.atan2(y, x);
  if (a < 0) a += 2 * Math.PI;
  return Math.round((a / (2 * Math.PI)) * 1440) % 1440;
}

/** Längste zusammenhängende Strecke von Stunden (über Mitternacht hinweg), die an ≥ 4 Tagen betroffen sind. */
function longestRun(perHod) {
  const hit = perHod.map((x) => x.size >= NIGHTLY_DAYS);
  const nHit = hit.filter(Boolean).length;
  if (!nHit || nHit > 20) return null;
  let start = -1; let len = 0;
  for (let s = 0; s < 24; s++) {
    if (!hit[s] || hit[(s + 23) % 24]) continue;
    let l = 0;
    while (l < 24 && hit[(s + l) % 24]) l++;
    if (l > len) { len = l; start = s; }
  }
  if (start < 0) return null;
  let days = 0;
  for (let k = 0; k < len; k++) days = Math.max(days, perHod[(start + k) % 24].size);
  return { start, len, days: Math.min(days, 7) };
}

const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

/**
 * Ist ein Router jeden Tag zur selben Zeit nicht erreichbar? history: 168 Zeichen (älteste Stunde zuerst, '0' = mindestens
 * 10 Min. am Stück weg), endHour = Stundenindex der letzten Stelle, outages: die gezählten Ausfälle [{ start, end, ms, open }]
 * (ohne eigene Ereignisse des Gateways, auch kurze).
 * → { kind: 'nightly' | 'flaky', from, to, days, minutes } oder null:
 *   nightly – an ≥ 4 Tagen zur selben Stunde weg, im Mittel ≥ 30 Min. (Wandschalter?),
 *   flaky   – zur selben Stunde wiederkehrende, aber kürzere Aussetzer (schwache Funkverbindung?).
 */
function daily({ history, endHour, outages = [] }) {
  if (typeof history !== 'string' || history.length !== 168) return null;
  const perHod = Array.from({ length: 24 }, () => new Set());
  const daysWithData = new Set();
  let upHours = 0;
  for (let i = 0; i < 168; i++) {
    const c = history[i];
    if (c === '-') continue;
    const start = (endHour - 167 + i) * HOUR;
    const day = dayKey(start);
    daysWithData.add(day);
    if (c === '0') perHod[new Date(start).getHours()].add(day);
    else upHours++;
  }
  if (daysWithData.size < NIGHTLY_DAYS || upHours < 24) return null;
  const list = (Array.isArray(outages) ? outages : []).filter((o) => o && Number.isFinite(o.start) && Number.isFinite(o.end) && o.end >= o.start);
  const inRun = (run) => (ms) => ((new Date(ms).getHours() - run.start + 24) % 24) < run.len;
  const pattern = (kind, run, sel) => {
    const closed = sel.filter((o) => !o.open);
    const from = circularMinute(sel.map((o) => minuteOfDay(o.start)));
    const to = circularMinute(closed.map((o) => minuteOfDay(o.end)));
    const minutes = closed.length ? closed.reduce((a, o) => a + o.ms, 0) / closed.length / 60_000 : null;
    return {
      kind,
      from: hhmm(from === null ? run.start * 60 : from),
      to: hhmm(to === null ? ((run.start + run.len) % 24) * 60 : to),
      days: run.days,
      minutes: minutes === null ? null : Math.max(1, Math.round(minutes)),
    };
  };
  // 1. weg (≥ 10 Min. am Stück) zur selben Stunde – und im Mittel lange genug für einen Wandschalter
  const long = longestRun(perHod);
  if (long) {
    const sel = list.filter((o) => o.ms >= LONG_MS && inRun(long)(o.start));
    const p = pattern('nightly', long, sel);
    if (sel.length && (p.minutes === null || p.minutes >= NIGHTLY_MIN)) return p;
  }
  // 2. kürzere Ausfälle (auch unter 10 Min.), die an ≥ 4 Tagen zur selben Stunde beginnen
  const perHodAll = Array.from({ length: 24 }, () => new Set());
  for (const o of list) perHodAll[new Date(o.start).getHours()].add(dayKey(o.start));
  const run = longestRun(perHodAll);
  if (!run) return null;
  return pattern('flaky', run, list.filter((o) => inRun(run)(o.start)));
}

/**
 * Befunde und Note.
 * input: { now, devices: [{ mac, name, kind, power, lastSeen (ms|null), reachable, flaps24h, battery, interval (s|null),
 *          history, outages: [{ start, end, ms, open }] }], usb3: [{ name, port }]|null, undervoltage: { now, count }|null,
 *          channel: { current, best }, networks: [{ ch, width, signal }]|null, restarts7d, rf: { connected, downMinutes },
 *          job: { state, to, missing: [mac] }|null }
 * → { score, word, worst, findings: [...], devices: Map mac → { state, reasons } }
 */
function evaluate(input) {
  const now = input.now;
  const endHour = Math.floor(now / HOUR);
  const findings = [];
  const perDev = new Map();
  const mark = (mac, sev, reason) => {
    const d = perDev.get(mac) || { state: 'ok', reasons: [] };
    if (RANK[sev] > (RANK[d.state] || 0) && sev !== 'info') d.state = sev;
    if (!d.reasons.includes(reason)) d.reasons.push(reason);
    perDev.set(mac, d);
  };
  const add = (f) => { findings.push(f); for (const m of f.devices || []) mark(m, f.severity, f.code); };

  const devices = (input.devices || []).filter((d) => d && d.kind !== 'coordinator');
  // 1. Router täglich zur selben Zeit weg: lange (im Mittel ≥ 30 Min.) → Wandschalter? (bad); kürzer → kurze Aussetzer
  // täglich um … (schwache Funkverbindung?, warn). Router mit demselben Muster (Beginn höchstens 1 h auseinander) sind
  // ein Befund – meist hängen sie am selben Wandschalter bzw. am selben schwachen Weg.
  const nightlyMacs = new Set();
  const groups = { nightly: [], flaky: [] };
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  for (const d of devices) {
    if (d.kind !== 'router') continue;
    const n = daily({ history: d.history, endHour, outages: d.outages || [] });
    if (!n) continue;
    if (n.kind === 'nightly') nightlyMacs.add(d.mac);
    const { kind, ...params } = n;
    if (params.minutes === null) delete params.minutes;
    const list = groups[kind];
    const g = list.find((x) => { const diff = Math.abs(toMin(x.params.from) - toMin(params.from)); return Math.min(diff, 1440 - diff) <= 60; });
    if (g) { g.devices.push(d.mac); g.params.days = Math.max(g.params.days, params.days); } else list.push({ devices: [d.mac], params });
  }
  for (const g of groups.nightly) add({ id: `router_nightly:${g.devices[0]}`, code: 'router_nightly', severity: 'bad', devices: g.devices, params: g.params });
  for (const g of groups.flaky) add({ id: `router_flaky_daily:${g.devices[0]}`, code: 'router_flaky_daily', severity: 'warn', devices: g.devices, params: g.params });
  // 2. Gerät nicht mehr gesehen
  const gone = new Set();
  for (const d of devices) {
    if (nightlyMacs.has(d.mac) || (d.reachable === true && d.kind === 'router')) continue;
    const age = d.lastSeen ? now - d.lastSeen : null;
    if (age === null) continue;
    if (d.power === 'battery') {
      const limit = Math.max(BATTERY_GONE_MIN_MS, d.interval ? 2 * d.interval * 1000 : 0);
      if (age < limit) continue;
    } else if (age < ROUTER_GONE_MS || d.reachable !== false) continue;
    gone.add(d.mac);
    add({ id: `device_gone:${d.mac}`, code: 'device_gone', severity: d.power === 'battery' ? 'warn' : 'bad', devices: [d.mac],
      params: { power: d.power === 'battery' ? 'battery' : 'mains', hours: Math.floor(age / HOUR) }, since: new Date(d.lastSeen).toISOString() });
  }
  // 3. Aussetzer, Batterie
  let flappy = 0;
  for (const d of devices) {
    if (nightlyMacs.has(d.mac) || gone.has(d.mac)) continue;
    const flaps = d.flaps24h || 0;
    if (flaps >= FLAPS_WARN) flappy++;
    const battery = Number.isInteger(d.battery) ? d.battery : null;
    if (battery !== null && battery <= BATTERY_WITH_FLAPS && flaps >= 1) {
      add({ id: `battery_flaps:${d.mac}`, code: 'battery_flaps', severity: 'warn', devices: [d.mac], params: { battery, count: flaps } });
      continue;
    }
    if (flaps >= FLAPS_WARN) add({ id: `flaps:${d.mac}`, code: 'flaps', severity: flaps >= FLAPS_BAD ? 'bad' : 'warn', devices: [d.mac], params: { count: flaps } });
    if (battery !== null && battery <= BATTERY_LOW) add({ id: `battery_low:${d.mac}`, code: 'battery_low', severity: 'warn', devices: [d.mac], params: { battery } });
  }
  // 4. Störquellen am Gateway
  const ch = input.channel || {};
  const ov = overlapping(ch.current, input.networks);
  if (ov) add({ id: 'wifi_overlap', code: 'wifi_overlap', severity: 'warn', params: { wifi: ov.wifi, zigbee: ch.current, best: ch.best && ch.best !== ch.current ? ch.best : null, signal: ov.signal } });
  for (const u of input.usb3 || []) add({ id: `usb3:${u.port}`, code: 'usb3', severity: 'warn', params: { name: u.name || null } });
  const uv = input.undervoltage;
  if (uv && (uv.now || uv.count > 0)) add({ id: 'undervoltage', code: 'undervoltage', severity: uv.now ? 'bad' : 'warn', params: { count: Math.max(uv.count || 0, uv.now ? 1 : 0), now: !!uv.now } });
  // 5. deCONZ selbst
  const rs = input.restarts7d || 0;
  if (rs >= RESTARTS_INFO) add({ id: 'restarts', code: 'restarts', severity: rs >= RESTARTS_BAD ? 'bad' : (rs >= RESTARTS_WARN ? 'warn' : 'info'), params: { count: rs } });
  const rf = input.rf || {};
  if (rf.connected === false) add({ id: 'rf_disconnected', code: 'rf_disconnected', severity: 'bad', params: { minutes: rf.downMinutes || 0 } });
  // 6. Viele Aussetzer überall, aber keine Störquelle → Standort des Pi
  const sources = findings.some((f) => ['wifi_overlap', 'usb3', 'undervoltage'].includes(f.code));
  if (!sources && devices.length && flappy >= 3 && flappy / devices.length >= 0.3) add({ id: 'pi_location', code: 'pi_location', severity: 'warn', params: { count: flappy } });
  // 7. Nach dem Kanalwechsel fehlende Geräte
  const job = input.job;
  if (job && job.state === 'checking' && Array.isArray(job.missing) && job.missing.length) {
    add({ id: `channel_missing:${job.to}`, code: 'channel_missing', severity: 'warn', devices: job.missing.slice(0, 64), params: { channel: job.to, count: job.missing.length } });
  }

  findings.sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  let score = 100;
  for (const f of findings) score -= WEIGHT[f.severity];
  score = Math.max(0, score);
  const worst = findings.length ? findings[0].severity : null;
  for (const d of devices) if (d.reachable === false && !perDev.has(d.mac)) mark(d.mac, 'warn', 'unreachable');
  return { score, word: score >= 80 ? 'good' : (score >= 50 ? 'fair' : 'poor'), worst, findings, devices: perDev };
}

module.exports = { evaluate, daily, circularMinute, WEIGHT, FLAPS_WARN, FLAPS_BAD, ROUTER_GONE_MS, BATTERY_GONE_MIN_MS, NIGHTLY_MIN };
