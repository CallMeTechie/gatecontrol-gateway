'use strict';

// Selbsttest „Was dieses Gateway kann“ (docs/platform-check.md): die Absicherung jeder Probe.
//
// Eine Probe bekommt ein `ctx` und darf am Netz nur über ctx.change() etwas ändern. change()
// merkt sich den Rückbau, BEVOR der Befehl läuft – so wird auch eine Änderung zurückgenommen,
// die gerade läuft, wenn die Zeit abläuft oder der Prozess beendet wird. Nach der Probe (fertig,
// Fehler, Zeitüberschreitung oder Abbruch) gilt immer dieselbe Reihenfolge:
//
//   1. abbrechen: ctx.check() wirft ab jetzt, neue Befehle und Änderungen laufen nicht mehr
//   2. auf Befehle warten, die schon unterwegs sind (execFile hat eine eigene Zeitgrenze)
//   3. Sockets schließen (ctx.onCleanup, in umgekehrter Reihenfolge)
//   4. Rückbau in umgekehrter Reihenfolge; Fehler dabei („gibt es nicht mehr“) zählen nicht
//
// Ergebnis einer Probe: { ok: true | false | null, reason, … } – null heißt „nicht prüfbar“.

const ABORTED = 'ABORTED';

class ProbeAborted extends Error {
  constructor() { super('probe aborted'); this.code = ABORTED; }
}

async function safeExec(exec, bin, args) {
  try {
    const r = await exec(bin, args);
    return r && typeof r === 'object' ? r : { ok: false, stdout: '', stderr: 'no result', code: 1 };
  } catch (err) {
    return { ok: false, stdout: '', stderr: String((err && err.message) || err), code: (err && err.code) || 1 };
  }
}

/**
 * probe(ctx) → Promise<result>
 * exec(bin, args) → Promise<{ ok, stdout, stderr, code }> (ohne Shell)
 * signal: AbortSignal des ganzen Laufs (Beenden des Gateways)
 */
async function runGuarded(probe, { exec, timeoutMs = 10_000, signal = null, onUndoError = null } = {}) {
  const ac = new AbortController();
  const undo = [];
  const closers = [];
  const inflight = new Set();
  let why = null;
  const stop = (reason) => { if (!why) why = reason; ac.abort(); };
  const onOuter = () => stop('aborted');
  if (signal) {
    if (signal.aborted) stop('aborted');
    else signal.addEventListener('abort', onOuter, { once: true });
  }
  const track = (p) => { inflight.add(p); p.finally(() => inflight.delete(p)); return p; };
  const ctx = {
    signal: ac.signal,
    check() { if (ac.signal.aborted) throw new ProbeAborted(); },
    /** Nur lesen (Werkzeug da? Liste anzeigen?). */
    exec(bin, args) { ctx.check(); return track(safeExec(exec, bin, args)); },
    /**
     * Eine Änderung: der Rückbau steht fest, bevor sie läuft. undoBin null: eine frühere
     * Änderung nimmt diese mit (z. B. eine Regel in der eigenen Prüftabelle).
     */
    change(bin, args, undoBin, undoArgs) {
      ctx.check();
      if (undoBin) undo.push([undoBin, undoArgs]);
      return track(safeExec(exec, bin, args));
    },
    /** Etwas, das nach der Probe geschlossen werden muss (Socket). */
    onCleanup(fn) { closers.push(fn); },
    /** Warten, abbrechbar. */
    sleep(ms) {
      return new Promise((resolve, reject) => {
        if (ac.signal.aborted) { reject(new ProbeAborted()); return; }
        const t = setTimeout(() => { ac.signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(new ProbeAborted()); };
        ac.signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  let timer = null;
  const ended = new Promise((resolve) => {
    timer = setTimeout(() => { stop('timeout'); resolve({ ok: null, reason: 'timeout' }); }, timeoutMs);
    ac.signal.addEventListener('abort', () => resolve({ ok: null, reason: why || 'aborted' }), { once: true });
  });
  let result;
  try {
    const run = Promise.resolve().then(() => probe(ctx)).then(
      (r) => r,
      (err) => (err && err.code === ABORTED ? { ok: null, reason: why || 'aborted' } : { ok: null, reason: 'error', detail: String((err && err.message) || err).slice(0, 120) }),
    );
    result = await Promise.race([run, ended]);
  } finally {
    clearTimeout(timer);
    if (!ac.signal.aborted) { why = why || 'done'; ac.abort(); }
    if (signal) signal.removeEventListener('abort', onOuter);
    await Promise.allSettled([...inflight]);
    for (const fn of closers.reverse()) {
      try { await fn(); } catch (_e) { /* schon zu */ }
    }
    for (const [bin, args] of undo.reverse()) {
      const r = await safeExec(exec, bin, args);
      if (!r.ok && onUndoError) onUndoError(bin, args, r);
    }
  }
  return result && typeof result === 'object' ? result : { ok: null, reason: 'error' };
}

module.exports = { runGuarded, safeExec, ProbeAborted, ABORTED };
