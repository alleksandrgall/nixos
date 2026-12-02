import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COLLECT = path.join(__dirname, 'collect.mjs');

const tmpDirs = [];
function makeTmp() {
  const d = fs.mkdtempSync(path.join('/tmp/opencode', 'tt-test-'));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}

function git(cwd, ...args) {
  const r = sh('git', args, { cwd });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function initRepo(dir, { branch = 'main', email = 'me@example.com', name = 'Tester' } = {}) {
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.email', email);
  git(dir, 'config', 'user.name', name);
  return dir;
}

function writeFile(dir, name, content = 'x\n') {
  fs.writeFileSync(path.join(dir, name), content);
}

function addAll(dir) {
  git(dir, 'add', '-A');
}

function commit(dir, message, { authorEmail, authorDate, committerDate, allowEmpty = false } = {}) {
  const env = { ...process.env };
  if (authorEmail) env.GIT_AUTHOR_EMAIL = authorEmail;
  if (authorDate) env.GIT_AUTHOR_DATE = authorDate;
  if (committerDate) env.GIT_COMMITTER_DATE = committerDate;
  const args = ['commit', '-q'];
  if (allowEmpty) args.push('--allow-empty');
  args.push('-m', message);
  const r = sh('git', args, { cwd: dir, env });
  if (r.status !== 0) throw new Error(`commit failed: ${r.stderr}`);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

function writeConfig(dir, cfg) {
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}

function runCollect(args) {
  return sh(process.execPath, [COLLECT, ...args]);
}

test('day boundaries, author-only matching, inclusive end, invalid date', () => {
  const dir = makeTmp();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initRepo(repo);

  // Europe/Moscow is UTC+3 without DST. Day 2026-11-15 spans
  // [2026-11-14T21:00:00Z, 2026-11-15T21:00:00Z).
  writeFile(repo, 'a.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-1 before start', { authorDate: '2026-11-14T20:59:59+00:00' }); // local 11-14
  writeFile(repo, 'b.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-2 at start', { authorDate: '2026-11-14T21:00:00+00:00' }); // local 11-15 00:00
  writeFile(repo, 'c.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-3 at end', { authorDate: '2026-11-15T20:59:59+00:00' }); // local 11-15 23:59:59
  writeFile(repo, 'd.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-4 after end', { authorDate: '2026-11-15T21:00:00+00:00' }); // local 11-16
  // old author date, new committer date -> excluded (filter by author date)
  writeFile(repo, 'e.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-5 stale author', { authorDate: '2026-11-13T12:00:00+00:00', committerDate: '2026-11-15T12:00:00+00:00' });
  // author inside, committer outside -> included, committer date preserved
  writeFile(repo, 'f.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-6 recent committer', { authorDate: '2026-11-15T12:00:00+00:00', committerDate: '2026-11-20T12:00:00+00:00' });
  // other author -> excluded even though in range
  writeFile(repo, 'g.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-7 someone else', { authorEmail: 'someone@else.com', authorDate: '2026-11-15T12:00:00+00:00' });

  const cfg = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['ME@example.com'],
    projects: [{ name: 'repo', path: repo, jiraProjects: ['TPLTFRM'] }],
  });

  const r = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const keys = out.projects[0].commits.map((c) => c.issueKeys[0]).sort();
  assert.deepEqual(keys, ['TPLTFRM-2', 'TPLTFRM-3', 'TPLTFRM-6']);

  const byKey = Object.fromEntries(out.projects[0].commits.map((c) => [c.issueKeys[0], c]));
  assert.equal(byKey['TPLTFRM-2'].localDate, '2026-11-15');
  assert.equal(byKey['TPLTFRM-3'].localDate, '2026-11-15');
  assert.ok(byKey['TPLTFRM-6'].committerDate.startsWith('2026-11-20'));

  const bad = runCollect(['--from', '2026-02-30', '--to', '2026-11-15', '--config', cfg]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --from date/);
});

test('worktrees, non-current branch, detached HEAD, dedup, stash excluded', () => {
  const dir = makeTmp();
  const main = path.join(dir, 'main');
  fs.mkdirSync(main, { recursive: true });
  initRepo(main);

  writeFile(main, 'base.txt'); addAll(main);
  commit(main, 'TPLTFRM-10 base', { authorDate: '2026-11-15T10:00:00+00:00' });

  // non-current branch with its own commit
  git(main, 'checkout', '-q', '-b', 'side');
  writeFile(main, 'side.txt'); addAll(main);
  commit(main, 'TPLTFRM-11 side branch', { authorDate: '2026-11-15T11:00:00+00:00' });
  git(main, 'checkout', '-q', 'main');

  // linked worktree whose path contains a space
  const wt2 = path.join(dir, 'my worktree');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', wt2);
  writeFile(wt2, 'feature.txt'); addAll(wt2);
  commit(wt2, 'TPLTFRM-12 feature worktree', { authorDate: '2026-11-15T12:00:00+00:00' });

  // detached HEAD worktree
  const wt3 = path.join(dir, 'detached');
  git(main, 'worktree', 'add', '-q', '--detach', wt3);
  writeFile(wt3, 'det.txt'); addAll(wt3);
  commit(wt3, 'TPLTFRM-13 detached', { authorDate: '2026-11-15T13:00:00+00:00' });

  // stash must be ignored
  writeFile(main, 'stash.txt'); addAll(main);
  const stash = sh('git', ['stash', 'push', '-q', '-m', 'TPLTFRM-14 stash'], {
    cwd: main,
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-11-15T14:00:00+00:00', GIT_COMMITTER_DATE: '2026-11-15T14:00:00+00:00' },
  });
  assert.equal(stash.status, 0, stash.stderr);

  // configure the same repo twice via two of its worktrees
  const cfg = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [
      { name: 'r1', path: main, jiraProjects: ['A'] },
      { name: 'r2', path: wt2, jiraProjects: ['B'] },
    ],
  });

  const r = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.projects.length, 1);
  const proj = out.projects[0];
  assert.deepEqual(proj.jiraProjects, ['A', 'B']);
  assert.ok(proj.paths.includes(main));
  assert.ok(proj.paths.includes(wt2));
  assert.ok(proj.paths.includes(wt3));

  const keys = proj.commits.map((c) => c.issueKeys[0]).sort();
  assert.deepEqual(keys, ['TPLTFRM-10', 'TPLTFRM-11', 'TPLTFRM-12', 'TPLTFRM-13']);
  assert.ok(!keys.includes('TPLTFRM-14'));

  const shas = proj.commits.map((c) => c.sha);
  assert.equal(new Set(shas).size, shas.length);

  const det = proj.commits.find((c) => c.issueKeys[0] === 'TPLTFRM-13');
  assert.ok(det);
  assert.deepEqual(det.tipBranches, []);

  const side = proj.commits.find((c) => c.issueKeys[0] === 'TPLTFRM-11');
  assert.deepEqual(side.tipBranches, ['refs/heads/side']);
});

test('cherry-pick dedup, merges separate, empty commits kept, branch hints not issueKeys', () => {
  const dir = makeTmp();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initRepo(repo);

  writeFile(repo, 'a.txt'); addAll(repo);
  const base = commit(repo, 'TPLTFRM-20 base', { authorDate: '2026-11-15T10:00:00+00:00' });

  writeFile(repo, 'b.txt'); addAll(repo);
  const orig = commit(repo, 'TPLTFRM-21 original', { authorDate: '2026-11-15T11:00:00+00:00' });

  // cherry-pick the same patch onto another branch with a different message/key
  git(repo, 'checkout', '-q', '-b', 'topic', base);
  const cpRes = sh('git', ['cherry-pick', '-n', orig], { cwd: repo });
  assert.equal(cpRes.status, 0, cpRes.stderr);
  const cp = commit(repo, 'TPLTFRM-22 cherry-picked', { authorDate: '2026-11-15T12:00:00+00:00' });
  git(repo, 'checkout', '-q', 'main');

  // branch whose name looks like an issue key must not leak into issueKeys
  git(repo, 'branch', 'feature/TPLTFRM-999', base);

  // a real merge commit
  writeFile(repo, 'm1.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-30 main side', { authorDate: '2026-11-15T13:00:00+00:00' });
  git(repo, 'checkout', '-q', '-b', 'merge-me', base);
  writeFile(repo, 'm2.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-31 merge-me side', { authorDate: '2026-11-15T13:30:00+00:00' });
  git(repo, 'checkout', '-q', 'main');
  const mergeEnv = {
    ...process.env,
    GIT_AUTHOR_DATE: '2026-11-15T14:00:00+00:00',
    GIT_COMMITTER_DATE: '2026-11-15T14:00:00+00:00',
  };
  const mRes = sh('git', ['merge', '-q', '--no-ff', 'merge-me', '-m', 'TPLTFRM-40 merge'], {
    cwd: repo,
    env: mergeEnv,
  });
  assert.equal(mRes.status, 0, mRes.stderr);

  // two distinct empty commits must not be collapsed
  commit(repo, 'TPLTFRM-50 empty one', { allowEmpty: true, authorDate: '2026-11-15T15:00:00+00:00' });
  commit(repo, 'TPLTFRM-51 empty two', { allowEmpty: true, authorDate: '2026-11-15T16:00:00+00:00' });

  const cfg = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [{ name: 'repo', path: repo, jiraProjects: ['TPLTFRM'] }],
  });

  const r = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const proj = out.projects[0];

  assert.deepEqual(proj.merges.map((m) => m.issueKeys[0]), ['TPLTFRM-40']);
  assert.ok(proj.commits.every((c) => !c.issueKeys.includes('TPLTFRM-40')));

  const rep = proj.commits.find((c) => c.duplicateShas.length > 0);
  assert.ok(rep, 'expected a commit with duplicate copies');
  assert.equal(rep.sha, orig);
  assert.ok(rep.issueKeys.includes('TPLTFRM-21'));
  assert.ok(rep.issueKeys.includes('TPLTFRM-22'));
  assert.equal(rep.duplicateShas.length, 1);
  assert.equal(rep.duplicates[0].sha, cp);
  assert.match(rep.duplicates[0].message, /TPLTFRM-22/);

  const emptyKeys = proj.commits.filter((c) => c.issueKeys.includes('TPLTFRM-50') || c.issueKeys.includes('TPLTFRM-51'));
  assert.equal(emptyKeys.length, 2);

  for (const c of proj.commits) assert.ok(!c.issueKeys.includes('TPLTFRM-999'));
});

test('missing configured repo exits non-zero; prunable worktree warns', () => {
  const dir = makeTmp();

  const missing = path.join(dir, 'nope');
  const cfg1 = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [{ name: 'x', path: missing, jiraProjects: [] }],
  });
  const r1 = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg1]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /does not exist/);

  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initRepo(repo);
  writeFile(repo, 'a.txt'); addAll(repo);
  commit(repo, 'TPLTFRM-60 main', { authorDate: '2026-11-15T10:00:00+00:00' });

  const zap = path.join(dir, 'zap');
  git(repo, 'worktree', 'add', '-q', '-b', 'zapbr', zap);
  fs.rmSync(path.join(zap, '.git'));

  const cfg2 = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [{ name: 'repo', path: repo, jiraProjects: [] }],
  });
  const r2 = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg2]);
  assert.equal(r2.status, 0, r2.stderr);
  const out = JSON.parse(r2.stdout);
  assert.ok(out.warnings.some((w) => /prunable/.test(w)));
  assert.deepEqual(out.projects[0].commits.map((c) => c.issueKeys[0]), ['TPLTFRM-60']);
});

test('binary patches with different content are not collapsed', () => {
  const dir = makeTmp();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initRepo(repo);

  fs.writeFileSync(path.join(repo, 'f.bin'), Buffer.from([0x00, 0x01, 0x00, 0x02]));
  addAll(repo);
  const base = commit(repo, 'TPLTFRM-300 base binary', { authorDate: '2026-11-15T10:00:00+00:00' });

  fs.writeFileSync(path.join(repo, 'f.bin'), Buffer.from([0x00, 0x01, 0x00, 0xaa]));
  addAll(repo);
  commit(repo, 'TPLTFRM-301 bin A', { authorDate: '2026-11-15T11:00:00+00:00' });

  git(repo, 'checkout', '-q', '-b', 'other', base);
  fs.writeFileSync(path.join(repo, 'f.bin'), Buffer.from([0x00, 0x01, 0x00, 0xbb]));
  addAll(repo);
  commit(repo, 'TPLTFRM-302 bin B', { authorDate: '2026-11-15T12:00:00+00:00' });

  const cfg = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [{ name: 'repo', path: repo, jiraProjects: ['TPLTFRM'] }],
  });
  const r = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const keys = out.projects[0].commits.map((c) => c.issueKeys[0]).sort();
  assert.deepEqual(keys, ['TPLTFRM-300', 'TPLTFRM-301', 'TPLTFRM-302']);
});

test('branch hints are unioned from duplicate copy; branch key is not auto-bound', () => {
  const dir = makeTmp();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initRepo(repo);

  writeFile(repo, 'a.txt'); addAll(repo);
  const base = commit(repo, 'TPLTFRM-200 base', { authorDate: '2026-11-15T10:00:00+00:00' });

  writeFile(repo, 'b.txt'); addAll(repo);
  const orig = commit(repo, 'TPLTFRM-201 original', { authorDate: '2026-11-15T11:00:00+00:00' });

  // The cherry-picked copy is the tip of TPLTFRM-123, not the representative.
  git(repo, 'checkout', '-q', '-b', 'TPLTFRM-123', base);
  const cpRes = sh('git', ['cherry-pick', '-n', orig], { cwd: repo });
  assert.equal(cpRes.status, 0, cpRes.stderr);
  const cp = commit(repo, 'TPLTFRM-202 cherry', { authorDate: '2026-11-15T12:00:00+00:00' });
  git(repo, 'checkout', '-q', 'main');

  const cfg = writeConfig(dir, {
    timezone: 'Europe/Moscow',
    gitAuthorEmails: ['me@example.com'],
    projects: [{ name: 'repo', path: repo, jiraProjects: ['TPLTFRM'] }],
  });
  const r = runCollect(['--from', '2026-11-15', '--to', '2026-11-15', '--config', cfg]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const proj = out.projects[0];

  const rep = proj.commits.find((c) => c.duplicateShas.length > 0);
  assert.ok(rep);
  assert.equal(rep.sha, orig);
  assert.equal(rep.duplicateShas[0], cp);
  // duplicate is the tip of TPLTFRM-123 -> hint unioned onto representative
  assert.ok(rep.tipBranches.includes('refs/heads/TPLTFRM-123'));
  // but the branch name is not turned into an issue key
  assert.ok(!rep.issueKeys.includes('TPLTFRM-123'));
  assert.ok(rep.issueKeys.includes('TPLTFRM-202'));
});
