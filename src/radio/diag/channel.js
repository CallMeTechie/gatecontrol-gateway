'use strict';

// Zigbee-Kanal bewerten (docs/radio.md „Zigbee-Diagnose“ › „Kanal“): Grundlage ist das WLAN der
// Umgebung (Kanal, Breite, Stärke aus dem Scan des Pi). Eine echte Messung der Zigbee-Kanäle
// (Energy-Scan) gibt deCONZ über seine Schnittstelle nicht her.
//
// Zigbee-Kanal z liegt bei 2405 + 5·(z − 11) MHz und ist 2 MHz breit. Ein WLAN mit 20 MHz belegt
// ±11 MHz um seine Mitte (2407 + 5·Kanal), mit 40 MHz ±21 MHz um die um 10 MHz verschobene Mitte.
// Voll überdeckt zählt 1, die Flanke (5 MHz daneben) 0,3 – jeweils gewichtet mit der Stärke
// (−50 dBm = 1, −90 dBm = 0). Note je Kanal 0–100. deCONZ nimmt nur 11, 15, 20 und 25 an.

const ALLOWED = Object.freeze([11, 15, 20, 25]);
const HYSTERESIS = 15;                  // so viel besser muss ein anderer Kanal sein
const OVERLAP_SIGNAL = -70;             // ab dieser Stärke ist ein WLAN auf dem Zigbee-Kanal ein Befund

const zigbeeFreq = (z) => 2405 + 5 * (z - 11);
function wifiSpan(n) {
  const primary = n.ch === 14 ? 2484 : 2407 + 5 * n.ch;
  if (n.width === 40 && (n.sec === 'above' || n.sec === 'below')) return { center: primary + (n.sec === 'above' ? 10 : -10), half: 21 };
  if (n.width === 40) return { center: primary, half: 21 };
  return { center: primary, half: 11 };
}
const weight = (signal) => Math.max(0, Math.min(1, (signal + 90) / 40));

/** Wie stark überdeckt dieses WLAN den Zigbee-Kanal? 1 (voll), 0,3 (Flanke) oder 0. */
function overlap(z, n) {
  const { center, half } = wifiSpan(n);
  const d = Math.abs(zigbeeFreq(z) - center);
  if (d < half + 1) return 1;
  if (d < half + 6) return 0.3;
  return 0;
}

/** Note eines Zigbee-Kanals aus den WLAN-Netzen: { ch, score, why, wifi: [Kanäle voll darüber] }. */
function scoreChannel(z, networks) {
  let load = 0;
  const over = new Set();
  for (const n of networks) {
    const o = overlap(z, n);
    load += o * weight(n.signal);
    if (o === 1 && n.signal >= -80) over.add(n.ch);
  }
  const score = Math.round(100 * Math.max(0, 1 - load / 1.5));
  const why = load < 0.1 ? 'free' : (load < 0.6 ? 'wifi' : 'wifi_strong');
  return { ch: z, score, why, wifi: [...over].sort((a, b) => a - b) };
}

/**
 * Kanalplan: { current, best, allowed, scores: [{ ch, score, why, wifi }] }. Ohne WLAN-Messung
 * best = null (why 'no_wifi_data'). Der aktuelle Kanal bleibt „best“, solange kein anderer um
 * mindestens 15 Punkte besser ist.
 */
function planChannel({ current = null, networks = null, allowed = ALLOWED } = {}) {
  if (!Array.isArray(networks)) {
    return { current, best: null, allowed: [...allowed], why: 'no_wifi_data', scores: allowed.map((ch) => ({ ch, score: null, why: 'no_wifi_data', wifi: [] })) };
  }
  const scores = allowed.map((z) => scoreChannel(z, networks));
  const top = [...scores].sort((a, b) => b.score - a.score || (a.ch === current ? -1 : b.ch === current ? 1 : b.ch - a.ch))[0];
  const cur = scores.find((s) => s.ch === current) || null;
  let best = top ? top.ch : null;
  if (cur && top && top.score - cur.score < HYSTERESIS) best = cur.ch;
  return { current, best, allowed: [...allowed], why: null, scores };
}

/** Stärkstes WLAN, das den Zigbee-Kanal voll überdeckt: { wifi, signal } oder null. */
function overlapping(z, networks) {
  if (!Number.isInteger(z) || !Array.isArray(networks)) return null;
  let hit = null;
  for (const n of networks) {
    if (overlap(z, n) !== 1) continue;
    if (!hit || n.signal > hit.signal) hit = { wifi: n.ch, signal: n.signal };
  }
  return hit && hit.signal >= OVERLAP_SIGNAL ? hit : null;
}

module.exports = { planChannel, scoreChannel, overlapping, overlap, zigbeeFreq, ALLOWED, HYSTERESIS, OVERLAP_SIGNAL };
