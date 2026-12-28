'use strict';

// Bericht nach einem gescheiterten Update an den Server (docs/auto-update.md). Quellen in /state:
//   update-report       schreibt update.sh vor dem Rollback (Phase, Grund, Protokoll des neuen Containers)
//   update.log          Protokoll von update.sh; Rückfall, solange auf dem Host eine ältere update.sh liegt
//   start-failure.json  schreibt ein Gateway, das beim Start scheitert (noteStartFailure)
// Dazu meldet das scheiternde Gateway seinen Grund gleich selbst (sendStartFailure): das hilft auch, wenn
// danach eine ältere Fassung läuft, die von Berichten nichts weiß.

const fs = require('node:fs');
const path = require('node:path');
const { redact, configLiterals } = require('./redact');

const REPORT_PATH = '/api/v1/gateway/update-report';
const REPORT_FILE = 'update-report';
const START_FILE = 'start-failure.json';
const SENT_FILE = 'update-report.sent';
const LOG_FILE = 'update.log';
const MAX_LOG = 16_000;         // Zeichen, die an den Server gehen
const READ_MAX = 256 * 1024;    // Ende von update.log
const RETRY_MS = 5 * 60_000;
const RETRY_OLD_SERVER_MS = 6 * 3600_000;
const REASONS = new Set(['pull_failed', 'no_space', 'up_failed', 'start_crash', 'unhealthy', 'health_timeout', 'out_of_memory', 'interrupted', 'unknown']);
const PHASES = new Set(['pull', 'up', 'health', 'start', 'unknown']);
// Fortschritt des Downloads, tausende Zeilen
const NOISE = / (?:Extracting|Downloading|Waiting|Verifying Checksum|Download complete|Pull complete|Pulling fs layer)\b/;
// Bevor Docker einen laufenden Container „unhealthy“ nennt, vergehen start-period 60 s und drei Versuche im
// Abstand von 60 s. Scheitert es früher, hat sich der Container beendet.
const EARLIEST_UNHEALTHY_S = 170;

function readTail(file, max) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function readJson(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : null; } catch { return null; }
}
const int = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);

/** update-report von update.sh → Felder und Protokoll, null wenn er nicht passt */
function parseReport(text) {
  if (typeof text !== 'string') return null;
  const cut = text.indexOf('\n---\n');
  if (cut < 0) return null;
  const kv = {};
  for (const l of text.slice(0, cut).split('\n')) { const i = l.indexOf('='); if (i > 0) kv[l.slice(0, i)] = l.slice(i + 1).trim(); }
  if (!kv.request_id) return null;
  return {
    request_id: kv.request_id,
    target_version: kv.target_version || null,
    phase: PHASES.has(kv.phase) ? kv.phase : 'unknown',
    reason: REASONS.has(kv.reason) ? kv.reason : 'unknown',
    exit_code: int(kv.exit_code),
    oom: kv.oom === 'true',
    restarts: int(kv.restarts),
    rolled_back: kv.rolled_back === 'true' ? true : (kv.rolled_back === 'false' ? false : null),
    at: int(kv.failed_at) ? int(kv.failed_at) * 1000 : null,
    log: text.slice(cut + 5).trim(),
  };
}

/** Letzter Lauf in update.log: { requestId, lines, finished }, null ohne Lauf */
function lastRun(text) {
  const lines = String(text || '').split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\[[^\]]+\] update start request_id=/.test(lines[i])) { start = i; break; }
  if (start < 0) return null;
  const run = lines.slice(start);
  const requestId = /request_id=(\S+)/.exec(run[0])[1];
  return { requestId: requestId === 'none' ? null : requestId, lines: run, finished: run.some((l) => /\] wrote last-pull /.test(l)) };
}

/** Ältere update.sh ohne Bericht: Grund aus update.log ableiten (nur, was dort wirklich steht). */
function reportFromLog(text) {
  const run = lastRun(text);
  if (!run || !run.requestId || !run.finished) return null;
  const at = (re) => { const l = run.lines.find((x) => re.test(x)); const t = l ? Date.parse((/^\[([^\]]+)\]/.exec(l) || [])[1]) : NaN; return Number.isFinite(t) ? t : null; };
  const has = (re) => run.lines.some((l) => re.test(l));
  const failed = has(/\] health ok=false/);
  const pullError = has(/\] pull reported error/);
  if (!failed && !pullError) return null;
  const started = at(/\] update start /);
  const ended = at(/\] health ok=/);
  let phase = 'health', reason = 'unknown';
  if (has(/no space left on device/i)) { reason = 'no_space'; phase = pullError ? 'pull' : 'up'; }
  else if (!failed) { reason = 'pull_failed'; phase = 'pull'; }
  else if (has(/\] compose up failed/)) { reason = 'up_failed'; phase = 'up'; }
  else if (started && ended && (ended - started) / 1000 < EARLIEST_UNHEALTHY_S) reason = 'start_crash';
  return {
    request_id: run.requestId, target_version: null, phase, reason, exit_code: null, oom: false, restarts: null,
    rolled_back: !failed ? false : (has(/\] rolling back to /) && !has(/\] rollback up failed$/)),
    at: ended, log: `== update.log\n${run.lines.filter((l) => !NOISE.test(l)).join('\n').trim()}`,
  };
}

/** Anfang und Ende behalten: vorn stehen Zustand und Container-Protokoll, hinten der Host */
function clip(text, max = MAX_LOG) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head - 5))}`;
}

/** Bericht zum letzten Update aus /state, geschwärzt; null, wenn es nichts zu melden gibt */
function buildReport(stateDir, { literals = [], version = null } = {}) {
  const last = readJson(path.join(stateDir, 'last-pull'));
  if (!last || !last.request_id) return null;
  let r = parseReport(readTail(path.join(stateDir, REPORT_FILE), READ_MAX));
  if (!r || r.request_id !== last.request_id) r = reportFromLog(readTail(path.join(stateDir, LOG_FILE), READ_MAX));
  if (!r || r.request_id !== last.request_id) return null;
  const sf = readJson(path.join(stateDir, START_FILE));
  let log = r.log;
  if (sf && sf.request_id === r.request_id && typeof sf.error === 'string') {
    log = `== Start von ${String(sf.version || '?').slice(0, 32)}\n${sf.error}\n\n${log}`;
    if (r.reason === 'unknown' || r.reason === 'unhealthy') r.reason = 'start_crash';
    if (!r.target_version && sf.version) r.target_version = String(sf.version).slice(0, 32);
  }
  return { ...r, source: 'host', running_version: version, at: r.at || last.pulled_at || null, log: clip(redact(log, { literals })) };
}

/** Läuft gerade ein Update (update.sh hat begonnen und noch kein Ergebnis)? → request_id oder null */
function runningUpdate(stateDir, now = Date.now()) {
  const text = readTail(path.join(stateDir, LOG_FILE), READ_MAX);
  const run = lastRun(text);
  if (!run || run.finished || !run.requestId) return null;
  let mtime = 0;
  try { mtime = fs.statSync(path.join(stateDir, LOG_FILE)).mtimeMs; } catch { /* gleich null */ }
  return now - mtime < 15 * 60_000 ? run.requestId : null;
}

/**
 * Das Gateway scheitert beim Start: Grund festhalten und – nur während eines Updates – gleich melden.
 * Wirft nie; `post` ist reporter.post (src/features/reporter.js) mit kurzem Zeitlimit.
 */
async function noteStartFailure({ stateDir, err, version, config = null, post = null }) {
  try {
    const requestId = runningUpdate(stateDir);
    if (!requestId) return false;
    const literals = configLiterals(config);
    const error = clip(redact(String((err && (err.stack || err.message)) || err), { literals }), 6000);
    try { fs.writeFileSync(path.join(stateDir, START_FILE), JSON.stringify({ request_id: requestId, version, at: Date.now(), error }), { mode: 0o600 }); } catch { /* melden geht trotzdem */ }
    if (!post) return false;
    const r = await post(REPORT_PATH, {
      source: 'start', request_id: requestId, target_version: version, running_version: null, phase: 'start', reason: 'start_crash',
      exit_code: 1, oom: false, restarts: null, rolled_back: null, at: Date.now(), log: `== Start von ${version}\n${error}`,
    });
    return !!r.ok;
  } catch { return false; }
}

class UpdateReporter {
  constructor({ stateDir, config, version, post, logger, now = Date.now }) {
    Object.assign(this, { stateDir, version, post, logger, now });
    this.literals = configLiterals(config);
    this.nextTryAt = 0;
    this.busy = false;
    this.nothingFor = null; // request_id des letzten Updates, zu dem es nichts zu melden gibt
  }

  /** Mit jedem Herzschlag: einen noch nicht gemeldeten Bericht senden. Wirft nie. */
  async tick() {
    if (this.busy || this.now() < this.nextTryAt) return;
    this.busy = true;
    try {
      const last = readJson(path.join(this.stateDir, 'last-pull'));
      if (!last || !last.request_id || last.request_id === this.nothingFor) return;
      const sentFile = path.join(this.stateDir, SENT_FILE);
      let sent = null;
      try { sent = fs.readFileSync(sentFile, 'utf8').trim(); } catch { /* noch keiner */ }
      const report = sent === last.request_id ? null : buildReport(this.stateDir, { literals: this.literals, version: this.version });
      if (!report) { this.nothingFor = last.request_id; return; }
      const r = await this.post(REPORT_PATH, report);
      if (r.ok) {
        this.nothingFor = report.request_id;
        try { fs.writeFileSync(sentFile, `${report.request_id}\n`); } catch { /* dann nach einem Neustart noch einmal */ }
        this.logger.info({ reason: report.reason, phase: report.phase }, 'Update report sent');
      } else {
        // 404: älterer Server ohne diesen Bericht
        this.nextTryAt = this.now() + (r.status === 404 ? RETRY_OLD_SERVER_MS : RETRY_MS);
      }
    } catch (err) {
      this.nextTryAt = this.now() + RETRY_MS;
      this.logger.warn({ err: err.message }, 'Update report failed');
    } finally { this.busy = false; }
  }
}

module.exports = { UpdateReporter, buildReport, parseReport, reportFromLog, noteStartFailure, runningUpdate, REPORT_PATH, MAX_LOG };
