#!/usr/bin/env node
// Read-only Git collector for the track-time skill.
// Node.js 24 ESM, no dependencies. Collects commits of configured authors from
// every local branch, remote-tracking ref, tag and linked-worktree HEAD.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9_]*-\d+\b/;

function fail(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

// Run git with an argv array (never a shell string). Returns the raw result.
function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    ...options,
  });
  if (result.error) {
    fail(`failed to run git: ${result.error.message}`);
  }
  return result;
}

// Run git and throw on a non-zero exit status.
function git(args, options = {}) {
  const result = runGit(args, options);
  if (result.status !== 0) {
    const err = new Error(`git ${args.join(' ')}: ${(result.stderr || '').trim()}`);
    err.stderr = result.stderr || '';
    throw err;
  }
  return result.stdout;
}

function validDate(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = { from: undefined, to: undefined, config: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') args.from = argv[++i];
    else if (a === '--to') args.to = argv[++i];
    else if (a === '--config') args.config = argv[++i];
    else fail(`unknown argument: ${a}`);
  }
  return args;
}

function loadConfig(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (e) {
    fail(`cannot read config file ${configPath}: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    fail(`config file ${configPath} is not valid JSON: ${e.message}`);
  }
}

function validateTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    fail(`invalid timezone: ${timezone}`);
  }
  return timezone;
}

function makeLocalDateFormatter(timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return (unixSeconds) => {
    const parts = dtf.formatToParts(new Date(unixSeconds * 1000));
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  };
}

function toIso(unixSeconds) {
  return new Date(unixSeconds * 1000).toISOString();
}

function issueKeysFrom(message) {
  const re = new RegExp(ISSUE_KEY_RE.source, 'g');
  const keys = new Set();
  let m;
  while ((m = re.exec(message)) !== null) keys.add(m[0]);
  return [...keys].sort();
}

function parseWorktreeList(output) {
  const tokens = output.split('\0');
  const worktrees = [];
  let cur = null;
  const finish = () => {
    if (cur) worktrees.push(cur);
    cur = null;
  };
  for (const tok of tokens) {
    if (tok === '') {
      finish();
    } else if (tok.startsWith('worktree ')) {
      finish();
      cur = {
        path: tok.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        prunable: null,
      };
    } else if (cur && tok.startsWith('HEAD ')) {
      cur.head = tok.slice('HEAD '.length);
    } else if (cur && tok.startsWith('branch ')) {
      cur.branch = tok.slice('branch '.length);
    } else if (cur && tok === 'detached') {
      cur.detached = true;
    } else if (cur && tok.startsWith('prunable')) {
      cur.prunable = tok;
    }
  }
  finish();
  return worktrees;
}

function inspectWorktrees(projectPath) {
  if (!fs.existsSync(projectPath)) {
    fail(`configured project path does not exist: ${projectPath}`);
  }
  let out;
  try {
    out = git(['-C', projectPath, 'worktree', 'list', '--porcelain', '-z']);
  } catch (e) {
    fail(`configured repo is not a readable git repository (${projectPath}): ${e.stderr || e.message}`);
  }
  return parseWorktreeList(out);
}

function commonDirOf(projectPath) {
  const out = git(['-C', projectPath, 'rev-parse', '--git-common-dir']);
  const rel = out.trim();
  const abs = path.isAbsolute(rel) ? rel : path.resolve(projectPath, rel);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

// Disable external diff/textconv/color so git config cannot change the output.
const SHOW_DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

function commitPaths(base, sha) {
  const out = git(['-C', base, 'show', '--format=', '--name-only', '-z', ...SHOW_DIFF_FLAGS, sha]);
  return out.split('\0').filter((p) => p.length > 0);
}

function patchIdOf(base, sha) {
  // --binary --full-index emit the real binary patch (full blob index + GIT
  // binary patch), so different binary contents get different patch-ids instead
  // of collapsing on a bare "Binary files ... differ".
  const patch = git(['-C', base, 'show', '--format=', ...SHOW_DIFF_FLAGS, '--full-index', '--binary', sha]);
  if (patch.trim() === '') return null; // empty commit, no patch
  const out = git(['-C', base, 'patch-id', '--stable'], { input: patch });
  return out.trim().split(/\s+/)[0] || null;
}

function refTipMap(base) {
  // refnames cannot contain spaces or newlines, so a single space is a safe
  // field separator with the default newline record separator.
  const out = git(['-C', base, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes']);
  const map = new Map();
  for (const line of out.split('\n')) {
    const sp = line.indexOf(' ');
    if (sp > 0) map.set(line.slice(sp + 1), line.slice(0, sp));
  }
  return map;
}

function tipBranches(refTips, sha) {
  const refs = [];
  for (const [ref, tip] of refTips) {
    if (tip === sha) refs.push(ref);
  }
  return refs.sort();
}

function containingBranches(base, sha) {
  const out = git(['-C', base, 'for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

function collectForRepo(worktrees, emails, timezone, from, to, warnings) {
  const valid = [];
  for (const wt of worktrees) {
    if (wt.prunable) {
      warnings.push(`skipping prunable worktree: ${wt.path} (${wt.prunable})`);
      continue;
    }
    if (!fs.existsSync(wt.path)) {
      warnings.push(`skipping missing worktree: ${wt.path}`);
      continue;
    }
    valid.push(wt);
  }
  if (valid.length === 0) return { commits: [], merges: [] };

  const base = valid[0].path;
  const refs = git(['-C', base, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const headShas = valid.map((wt) => wt.head).filter(Boolean);
  const revargs = [...new Set([...refs, ...headShas])];
  if (revargs.length === 0) return { commits: [], merges: [] };

  const logOut = git(['-C', base, 'log', '--no-decorate', '--no-show-signature', '--no-color', '-z', '--format=%H%x00%P%x00%ae%x00%at%x00%ct%x00%B', ...revargs]);

  const fields = logOut.split('\0');
  const bySha = new Map();
  for (let i = 0; i + 5 < fields.length; i += 6) {
    const commit = {
      sha: fields[i],
      parents: fields[i + 1].split(' ').filter(Boolean),
      authorEmail: fields[i + 2],
      authorDate: parseInt(fields[i + 3], 10),
      committerDate: parseInt(fields[i + 4], 10),
      message: fields[i + 5],
    };
    if (!bySha.has(commit.sha)) bySha.set(commit.sha, commit);
  }

  const emailSet = new Set(emails);
  const localDate = makeLocalDateFormatter(timezone);
  const inPeriod = [];
  for (const commit of bySha.values()) {
    if (!emailSet.has(commit.authorEmail.toLowerCase())) continue;
    const ld = localDate(commit.authorDate);
    if (ld < from || ld > to) continue;
    commit.localDate = ld;
    inPeriod.push(commit);
  }

  const merges = [];
  const nonMerge = [];
  for (const commit of inPeriod) {
    if (commit.parents.length > 1) merges.push(commit);
    else nonMerge.push(commit);
  }

  for (const commit of nonMerge) {
    commit.issueKeys = issueKeysFrom(commit.message);
    commit.paths = commitPaths(base, commit.sha);
    commit.patchId = patchIdOf(base, commit.sha);
  }

  nonMerge.sort((a, b) => a.authorDate - b.authorDate || a.sha.localeCompare(b.sha));

  const refTips = refTipMap(base);
  const groups = [];
  const groupIndex = new Map();
  for (const commit of nonMerge) {
    // Identical non-empty patches (cherry-pick/rebase) share a patch-id and are
    // one evidence commit. Empty commits have no patch-id and are never merged.
    const key = commit.patchId != null ? `p:${commit.patchId}` : `s:${commit.sha}`;
    if (!groupIndex.has(key)) {
      groupIndex.set(key, groups.length);
      groups.push([]);
    }
    groups[groupIndex.get(key)].push(commit);
  }

  const commits = groups.map((group) => {
    const rep = group[0];
    const dups = group.slice(1);
    const issueKeys = new Set();
    // Branch hints are unioned across all copies (representative + duplicates):
    // a branch whose tip is only a cherry-picked copy still contributes its hint.
    // These are hints only; no issue key is derived from a branch name.
    const tipBranchesSet = new Set();
    const containingBranchesSet = new Set();
    for (const commit of group) {
      for (const key of commit.issueKeys) issueKeys.add(key);
      for (const ref of tipBranches(refTips, commit.sha)) tipBranchesSet.add(ref);
      for (const ref of containingBranches(base, commit.sha)) containingBranchesSet.add(ref);
    }
    return {
      sha: rep.sha,
      message: rep.message,
      authorEmail: rep.authorEmail,
      authorDate: toIso(rep.authorDate),
      committerDate: toIso(rep.committerDate),
      localDate: rep.localDate,
      issueKeys: [...issueKeys].sort(),
      paths: rep.paths,
      containingBranches: [...containingBranchesSet].sort(),
      tipBranches: [...tipBranchesSet].sort(),
      duplicateShas: dups.map((d) => d.sha),
      duplicates: dups.map((d) => ({
        sha: d.sha,
        message: d.message,
        authorDate: toIso(d.authorDate),
        committerDate: toIso(d.committerDate),
        localDate: d.localDate,
      })),
    };
  });

  commits.sort((a, b) => a.authorDate.localeCompare(b.authorDate) || a.sha.localeCompare(b.sha));

  merges.sort((a, b) => a.authorDate - b.authorDate || a.sha.localeCompare(b.sha));
  const mergeOut = merges.map((commit) => ({
    sha: commit.sha,
    date: toIso(commit.authorDate),
    message: commit.message,
    issueKeys: issueKeysFrom(commit.message),
  }));

  return { commits, merges: mergeOut };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from || !args.to) fail('--from and --to are required (ISO YYYY-MM-DD)');
  if (!validDate(args.from)) fail(`invalid --from date: ${args.from}`);
  if (!validDate(args.to)) fail(`invalid --to date: ${args.to}`);
  if (args.from > args.to) fail(`--from (${args.from}) must not be after --to (${args.to})`);

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const configPath = args.config ? expandHome(args.config) : path.resolve(scriptDir, '..', 'config.json');
  const cfg = loadConfig(configPath);

  const timezone = validateTimezone(cfg.timezone ?? 'Europe/Moscow');
  const emails = (cfg.gitAuthorEmails ?? []).map((e) => String(e).toLowerCase());
  const projects = Array.isArray(cfg.projects) ? cfg.projects : [];

  const warnings = [];
  const byCommonDir = new Map();

  for (const project of projects) {
    const projectPath = expandHome(String(project.path ?? ''));
    if (!projectPath) fail('project without path in config');
    const worktrees = inspectWorktrees(projectPath);
    const commonDir = commonDirOf(projectPath);
    if (!byCommonDir.has(commonDir)) {
      byCommonDir.set(commonDir, {
        name: project.name,
        path: projectPath,
        configuredPaths: new Set(),
        jiraProjects: new Set(),
        worktrees: new Map(),
      });
    }
    const entry = byCommonDir.get(commonDir);
    entry.configuredPaths.add(projectPath);
    for (const jp of project.jiraProjects ?? []) entry.jiraProjects.add(String(jp));
    for (const wt of worktrees) entry.worktrees.set(wt.path, wt);
  }

  const result = { from: args.from, to: args.to, timezone, projects: [], warnings };

  for (const entry of byCommonDir.values()) {
    const worktrees = [...entry.worktrees.values()];
    const { commits, merges } = collectForRepo(worktrees, emails, timezone, args.from, args.to, warnings);
    const paths = new Set([...entry.configuredPaths, ...worktrees.map((wt) => wt.path)]);
    result.projects.push({
      name: entry.name,
      path: entry.path,
      paths: [...paths].sort(),
      jiraProjects: [...entry.jiraProjects].sort(),
      commits,
      merges,
    });
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main();
