'use strict';

// scripts/release-state.js: was ein Release-Lauf auf main tun muss.
// Regression für Lauf 49893533273 (#105): Bump auf 1.66.0 gepusht, Image-Build
// abgebrochen, „Re-run failed jobs“ bumpte erneut und scheiterte am Push.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { decide, compare, bump, bumpKind } = require('../scripts/release-state');

const map = (o = {}) => (tag) => o[tag] || null;
const set = (...items) => (x) => items.includes(x);
const BUMP = (v) => `chore: bump version to ${v}`;

test('Hilfen: compare, bump, bumpKind', () => {
  assert.equal(compare('1.66.0', '1.65.9'), 1);
  assert.equal(compare('1.9.0', '1.10.0'), -1);
  assert.equal(compare('2.0.0', '2.0.0'), 0);
  assert.equal(bump('1.65.1', 'minor'), '1.66.0');
  assert.equal(bump('1.65.1', 'patch'), '1.65.2');
  assert.equal(bumpKind(['fix: a', 'feat(mqtt): b (#105)']), 'minor');
  assert.equal(bumpKind(['fix: a', 'feature-flag docs', BUMP('1.0.0')]), 'patch');
  assert.equal(bumpKind(['feat!: x']), 'minor');
  assert.throws(() => compare('1.2', '1.2.0'));
});

test('normaler Lauf: nichts offen -> release mit Bump', () => {
  const r = decide({
    triggerSubject: 'fix(mqtt): x (#104)', after: [], head: { sha: 'h', version: '1.65.0' },
    baseVersion: '1.65.0', sinceBase: ['fix(mqtt): x (#104)'],
    tagCommit: map({ 'v1.65.0': 'b' }), releaseExists: set('v1.65.0'),
  });
  assert.equal(r.mode, 'release');
  assert.equal(r.tag, 'v1.65.1');
  assert.equal(r.latest, true);
});

test('feat -> Minor', () => {
  const r = decide({
    triggerSubject: 'feat(radio): y (#103)', after: [], head: { sha: 'h', version: '1.64.0' },
    baseVersion: '1.64.0', sinceBase: ['feat(radio): y (#103)'],
    tagCommit: map({ 'v1.64.0': 'b' }), releaseExists: set('v1.64.0'),
  });
  assert.deepEqual([r.mode, r.version], ['release', '1.65.0']);
});

test('Re-run nach Abbruch hinter dem Bump-Push -> resume derselben Version (kein Tag vorhanden)', () => {
  // genau der Fall #105: HEAD = Bump-Commit 1.66.0, kein Tag, kein Release
  const r = decide({
    triggerSubject: 'feat(mqtt): Themenprüfung (#105)', after: [{ sha: 'fd6', subject: BUMP('1.66.0') }],
    head: { sha: 'fd6', version: '1.66.0' }, baseVersion: '1.65.1',
    sinceBase: [BUMP('1.66.0'), 'feat(mqtt): Themenprüfung (#105)'],
    tagCommit: map({ 'v1.65.1': 'b' }), releaseExists: set('v1.65.1'),
  });
  assert.equal(r.mode, 'resume');
  assert.equal(r.tag, 'v1.66.0');
  assert.equal(r.sha, 'fd6');
  assert.equal(r.latest, true);
});

test('Re-run: Tag schon gesetzt, Release fehlt -> resume am Tag-Commit', () => {
  const r = decide({
    triggerSubject: 'fix: a', after: [{ sha: 'bmp', subject: BUMP('1.65.2') }],
    head: { sha: 'bmp', version: '1.65.2' }, baseVersion: '1.65.2', sinceBase: [],
    tagCommit: map({ 'v1.65.2': 'tagged' }), releaseExists: set(),
  });
  assert.deepEqual([r.mode, r.sha], ['resume', 'tagged']);
});

test('Re-run nach vollständigem Release -> skip', () => {
  const r = decide({
    triggerSubject: 'fix: a', after: [{ sha: 'bmp', subject: BUMP('1.65.2') }],
    head: { sha: 'bmp', version: '1.65.2' }, baseVersion: '1.65.2', sinceBase: [],
    tagCommit: map({ 'v1.65.2': 'bmp' }), releaseExists: set('v1.65.2'),
  });
  assert.equal(r.mode, 'skip');
});

test('Re-run, während die Version längst von einem neueren Release überholt ist -> skip', () => {
  // 1.65.2 offen, danach feat gemergt -> 1.66.0 veröffentlicht (1.65.2 bleibt Lücke)
  const r = decide({
    triggerSubject: 'fix: a',
    after: [{ sha: 'b1', subject: BUMP('1.65.2') }, { sha: 'f', subject: 'feat: b' }, { sha: 'b2', subject: BUMP('1.66.0') }],
    head: { sha: 'b2', version: '1.66.0' }, baseVersion: '1.66.0', sinceBase: [],
    tagCommit: map({ 'v1.66.0': 'b2' }), releaseExists: set('v1.66.0'),
  });
  assert.equal(r.mode, 'skip');
});

test('Re-run einer älteren offenen Version, neuere schon gebumpt aber offen -> resume ohne :latest', () => {
  const r = decide({
    triggerSubject: 'fix: a',
    after: [{ sha: 'b1', subject: BUMP('1.65.2') }, { sha: 'x', subject: 'fix: b' }, { sha: 'b2', subject: BUMP('1.65.3') }],
    head: { sha: 'b2', version: '1.65.3' }, baseVersion: '1.65.1', sinceBase: [],
    tagCommit: map(), releaseExists: set(),
  });
  assert.deepEqual([r.mode, r.version, r.sha, r.latest], ['resume', '1.65.2', 'b1', false]);
});

test('Re-run, nachdem ein späterer Lauf die Version übernommen hat (adopt) -> skip bzw. resume am Tag', () => {
  const base = {
    triggerSubject: 'feat: a', after: [{ sha: 'bmp', subject: BUMP('1.66.0') }, { sha: 'm', subject: 'fix: b' }],
    head: { sha: 'm', version: '1.66.0' }, baseVersion: '1.66.0', sinceBase: ['fix: b'],
  };
  assert.equal(decide({ ...base, tagCommit: map({ 'v1.66.0': 'm' }), releaseExists: set('v1.66.0') }).mode, 'skip');
  const r = decide({ ...base, tagCommit: map({ 'v1.66.0': 'm' }), releaseExists: set() });
  assert.deepEqual([r.mode, r.sha], ['resume', 'm']);
});

test('neuer Push auf main bei offener Version (fix nach feat-Bump) -> adopt: 1.66.0 mit allem bis HEAD', () => {
  // der Merge dieses PRs: HEAD = Merge, package.json 1.66.0 (aus #105), kein Tag v1.66.0
  const r = decide({
    triggerSubject: 'fix(ci): Release nach Abbruch fortsetzen', after: [],
    head: { sha: 'merge', version: '1.66.0' }, baseVersion: '1.65.1',
    sinceBase: ['fix(ci): Release nach Abbruch fortsetzen', BUMP('1.66.0'), 'feat(mqtt): Themenprüfung (#105)'],
    tagCommit: map({ 'v1.65.1': 'b' }), releaseExists: set('v1.65.1'),
  });
  assert.deepEqual([r.mode, r.tag, r.sha, r.latest], ['adopt', 'v1.66.0', 'merge', true]);
});

test('offene Patch-Version, danach feat -> release darüber hinaus (Minor), keine doppelte Nummer', () => {
  const r = decide({
    triggerSubject: 'feat: neu', after: [], head: { sha: 'h', version: '1.65.2' }, baseVersion: '1.65.1',
    sinceBase: ['feat: neu', BUMP('1.65.2'), 'fix: alt'],
    tagCommit: map({ 'v1.65.1': 'b' }), releaseExists: set('v1.65.1'),
  });
  assert.deepEqual([r.mode, r.version], ['release', '1.66.0']);
});

test('von der concurrency-Gruppe verworfener feat-Lauf zählt mit -> Minor', () => {
  const r = decide({
    triggerSubject: 'fix: c', after: [], head: { sha: 'h', version: '1.65.1' }, baseVersion: '1.65.1',
    sinceBase: ['fix: c', 'feat: b'],
    tagCommit: map({ 'v1.65.1': 'b' }), releaseExists: set('v1.65.1'),
  });
  assert.deepEqual([r.mode, r.version], ['release', '1.66.0']);
});

test('Tag ohne Release auf der main-Version -> zuerst resume am Tag', () => {
  const r = decide({
    triggerSubject: 'fix: b', after: [], head: { sha: 'h', version: '1.65.2' }, baseVersion: '1.65.2',
    sinceBase: ['fix: b'], tagCommit: map({ 'v1.65.2': 't' }), releaseExists: set(),
  });
  assert.deepEqual([r.mode, r.tag, r.sha], ['resume', 'v1.65.2', 't']);
});

test('berechneter Tag existiert schon -> skip', () => {
  const r = decide({
    triggerSubject: 'fix: b', after: [], head: { sha: 'h', version: '1.65.1' }, baseVersion: '1.65.1',
    sinceBase: ['fix: b'], tagCommit: map({ 'v1.65.1': 'a', 'v1.65.2': 'x' }), releaseExists: set('v1.65.1'),
  });
  assert.equal(r.mode, 'skip');
});

test('Lauf eines Bump-Commits selbst -> skip (keine Schleife)', () => {
  const r = decide({
    triggerSubject: BUMP('1.66.0'), after: [], head: { sha: 'h', version: '1.66.0' }, baseVersion: '1.65.1',
    sinceBase: [], tagCommit: map(), releaseExists: set(),
  });
  assert.equal(r.mode, 'skip');
});

test('CLI gegen ein echtes Git-Repo: Fall #105 (Merge nach offenem Bump) -> adopt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-release-state-'));
  try {
    const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    const commit = (msg, version) => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
      fs.writeFileSync(path.join(dir, 'log.txt'), `${msg}\n`, { flag: 'a' });
      g('add', 'package.json', 'log.txt');
      g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '-q', '-m', msg);
      return g('rev-parse', 'HEAD');
    };
    g('init', '-q');
    commit(BUMP('1.65.1'), '1.65.1');
    g('-c', 'tag.gpgsign=false', 'tag', 'v1.65.1');
    commit('feat(mqtt): Themenprüfung (#105)', '1.65.1');
    commit(BUMP('1.66.0'), '1.66.0');
    const merge = commit('fix(ci): fortsetzen', '1.66.0');
    // gh-Ersatz: Release nur für v1.65.1
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'),
      '#!/bin/sh\ncase "$2" in *releases/tags/v1.65.1) exit 0;; esac\necho "gh: Not Found (HTTP 404)" >&2\nexit 1\n',
      { mode: 0o755 });
    const out = path.join(dir, 'out.txt');
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-state.js')], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_SHA: merge,
        GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: out, HEAD_COMMIT_MSG: 'fix(ci): fortsetzen\n\nText' },
    });
    const kv = Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.split('=')));
    assert.deepEqual(kv, { mode: 'adopt', tag: 'v1.66.0', version: '1.66.0', sha: merge, latest: 'true' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
