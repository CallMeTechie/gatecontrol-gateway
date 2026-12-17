#!/usr/bin/env node
'use strict';

// Entscheidet im Release-Workflow (.github/workflows/release.yml), was ein Lauf
// bei einem Push auf main tun muss. Tests: tests/release_state.test.js.
//
// Hintergrund: Lauf 49893533273 (#105) hat package.json auf 1.66.0 gehoben und den
// Bump-Commit auf main gepusht, dann brach der Image-Build ab. „Re-run failed jobs“
// rechnete von 1.66.0 aus erneut hoch, sein Push wurde abgelehnt (non-fast-forward)
// – 1.66.0 blieb ohne Tag, Image und GitHub-Release, und es gab keinen Weg, den Lauf
// fortzusetzen.
//
// Modi:
//   release  neue Version: package.json heben, Bump-Commit pushen (bei bewegtem main
//            rebase und erneut), Image bauen, Tag auf den gelandeten Commit, Release.
//   adopt    package.json auf main nennt schon eine Version ohne Tag und ohne Release
//            (Bump gepusht, Lauf danach abgebrochen). Ein neuer Push veröffentlicht
//            genau diese offene Version mit allem bis HEAD – ohne weiteren Bump –,
//            solange sie für die Änderungen seit dem letzten Release reicht
//            (feat → mindestens Minor). Reicht sie nicht, wird regulär darüber
//            hinaus gehoben (release) und die offene Nummer bleibt eine Lücke.
//   resume   der Neustart eines Laufs, dessen Bump-Commit nach dem auslösenden Commit
//            schon auf main liegt, aber noch nicht veröffentlicht ist: kein neuer
//            Bump; Image und Release werden für genau diese Version nachgeholt
//            (Checkout des Bump-Commits bzw. des schon gesetzten Tags).
//   skip     schon veröffentlicht, von einer neueren Version mit ausgeliefert, oder
//            der Lauf eines Bump-Commits selbst.
//
// Tag-Regel: Der Tag entsteht erst, wenn Image und Release-Dateien gebaut sind, und
// nur auf einem Commit, der auf main liegt. „Kein Tag“ heißt damit „nicht
// veröffentlicht“; ein Tag ohne Release (Abbruch im Release-Schritt selbst) wird beim
// nächsten Lauf fortgesetzt.
//
// Aufruf: node scripts/release-state.js
//   liest GITHUB_SHA, GITHUB_REPOSITORY, HEAD_COMMIT_MSG (erste Zeile zählt); schreibt
//   mode/tag/version/sha/latest nach GITHUB_OUTPUT. Braucht GH_TOKEN für die
//   Release-Abfrage und einen Checkout von main mit allen Tags (fetch-depth: 0).

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const BUMP_RE = /^chore: bump version to (\d+\.\d+\.\d+)$/;
const FEAT_RE = /^feat(\([^)]*\))?!?:/;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function parse(v) {
  const m = VERSION_RE.exec(String(v));
  if (!m) throw new Error(`keine Version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function bump(version, kind) {
  const [maj, min, pat] = parse(version);
  return kind === 'minor' ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
}

/** minor, sobald seit dem letzten Release ein feat-Commit dabei ist, sonst patch. */
function bumpKind(subjects) {
  return subjects.some((s) => FEAT_RE.test(s)) ? 'minor' : 'patch';
}

/**
 * @param {object} p
 * @param {string}   p.triggerSubject  erste Zeile des auslösenden Commits
 * @param {{sha: string, subject: string}[]} p.after  Commits GITHUB_SHA..HEAD, älteste zuerst
 * @param {{sha: string, version: string}} p.head      main-HEAD und seine package.json-Version
 * @param {string|null} p.baseVersion  Version des nächsten Tags vX.Y.Z vor HEAD (letztes Release)
 * @param {string[]} p.sinceBase       Betreffzeilen seit diesem Tag (ohne ihn)
 * @param {(tag: string) => string|null} p.tagCommit  Commit eines Tags oder null
 * @param {(tag: string) => boolean} p.releaseExists
 * @returns {{mode: 'release'|'adopt'|'resume'|'skip', tag: string, version: string,
 *            sha: string, latest: boolean, reason: string}}
 */
function decide({ triggerSubject, after, head, baseVersion, sinceBase, tagCommit, releaseExists }) {
  const out = (mode, version, sha, latest, reason) => ({ mode, tag: `v${version}`, version, sha, latest, reason });

  if (BUMP_RE.test(triggerSubject)) {
    return out('skip', head.version, '', false, 'Lauf eines Bump-Commits – nichts zu tun');
  }

  // 1) Nach dem auslösenden Commit liegt schon ein Bump: dieser Commit wurde bereits
  //    (in einem früheren Versuch dieses Laufs oder von einem späteren) gehoben.
  const bumpIdx = after.findIndex((c) => BUMP_RE.test(c.subject));
  if (bumpIdx >= 0) {
    const version = BUMP_RE.exec(after[bumpIdx].subject)[1];
    const tag = `v${version}`;
    if (releaseExists(tag)) return out('skip', version, '', false, `${tag} ist bereits veröffentlicht`);
    if (baseVersion && compare(baseVersion, version) > 0) {
      return out('skip', version, '', false, `mit v${baseVersion} schon ausgeliefert`);
    }
    // Hat ein späterer Lauf (adopt) die Version schon übernommen, gilt sein Tag.
    const sha = tagCommit(tag) || after[bumpIdx].sha;
    return out('resume', version, sha, version === head.version,
      `${tag} ohne GitHub-Release – Image und Release werden nachgeholt`);
  }

  // 2) Normaler Lauf. Ist die Version auf main schon gehoben, aber nicht veröffentlicht?
  const headTag = `v${head.version}`;
  const published = releaseExists(headTag);
  const headTagCommit = tagCommit(headTag);
  if (!published && headTagCommit) {
    // Tag gesetzt, Release fehlt (Abbruch im Release-Schritt): erst diese Version
    // fertig machen. Dieser Commit kommt mit dem nächsten Release.
    return out('resume', head.version, headTagCommit, true,
      `${headTag} ohne GitHub-Release – wird zuerst nachgeholt`);
  }

  const pending = !published && !!baseVersion && compare(head.version, baseVersion) > 0;
  const from = pending ? baseVersion : head.version;
  // Art aus allen Commits seit dem letzten Release (ein abgebrochener oder von der
  // concurrency-Gruppe verworfener Lauf eines feat-Merges zählt mit).
  const kind = bumpKind(sinceBase.length ? sinceBase : [triggerSubject]);
  const needed = bump(from, kind);

  if (pending && compare(head.version, needed) >= 0) {
    return out('adopt', head.version, head.sha, true,
      `${headTag} ist gehoben, aber nicht veröffentlicht – wird mit dem Stand von main veröffentlicht`);
  }
  if (tagCommit(`v${needed}`)) {
    return out('skip', needed, '', false, `Tag v${needed} existiert bereits`);
  }
  return out('release', needed, '', true,
    pending ? `${headTag} offen, reicht aber nicht (seit v${baseVersion}: ${kind}) – neues Release`
      : 'neues Release');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function main() {
  const sha = process.env.GITHUB_SHA;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!sha || !repo) {
    console.error('Aufruf: GITHUB_SHA=… GITHUB_REPOSITORY=… [HEAD_COMMIT_MSG=…] node scripts/release-state.js');
    process.exit(2);
  }
  const lines = (s) => (s ? s.split('\n') : []);
  const tagCommit = (tag) => {
    try { return git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]); } catch { return null; }
  };
  let baseTag = null;
  try {
    baseTag = git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*', 'HEAD']);
  } catch { /* noch kein Tag */ }

  const result = decide({
    triggerSubject: lines(process.env.HEAD_COMMIT_MSG || git(['log', '-1', '--format=%s', sha]))[0] || '',
    after: lines(git(['log', '--reverse', '--format=%H %s', `${sha}..HEAD`])).map((l) => {
      const i = l.indexOf(' ');
      return { sha: l.slice(0, i), subject: l.slice(i + 1) };
    }),
    head: { sha: git(['rev-parse', 'HEAD']), version: JSON.parse(fs.readFileSync('package.json', 'utf8')).version },
    baseVersion: baseTag ? baseTag.replace(/^v/, '') : null,
    sinceBase: baseTag ? lines(git(['log', '--format=%s', `${baseTag}..HEAD`])) : [],
    tagCommit,
    releaseExists: (tag) => {
      try {
        execFileSync('gh', ['api', `repos/${repo}/releases/tags/${tag}`, '--silent'],
          { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
        return true;
      } catch (err) {
        // Nur „nicht gefunden“ heißt „kein Release“; jeder andere Fehler bricht ab,
        // statt ein Release doppelt anzulegen oder fälschlich zu überspringen.
        if (/HTTP 404/.test(String(err.stderr))) return false;
        throw err;
      }
    },
  });

  console.log(`mode=${result.mode} tag=${result.tag}: ${result.reason}`);
  const text = `mode=${result.mode}\ntag=${result.tag}\nversion=${result.version}\nsha=${result.sha}\nlatest=${result.latest}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}

if (require.main === module) main();

module.exports = { decide, compare, bump, bumpKind };
