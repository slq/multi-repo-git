// Git plumbing. No dependency on the vscode module, so it can be tested with plain node.
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

let gitBinary = 'git';

export function setGitBinary(binary: string | undefined): void {
  gitBinary = binary || 'git';
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Written to the process's stdin. */
  input?: string;
  timeoutMs?: number;
  /** Treat path arguments as literal file names, not glob patterns. */
  literal?: boolean;
  /** Pass input and output through byte for byte (as latin1 text), for content in any encoding. */
  binary?: boolean;
  env?: Record<string, string>;
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_MERGE_AUTOEDIT: 'no',
      GIT_EDITOR: 'true',
      ...opts.env,
    };
    const encoding = opts.binary ? 'latin1' : 'utf8';
    if (opts.literal) {
      env.GIT_LITERAL_PATHSPECS = '1';
    }
    let done = false;
    const finish = (r: GitResult) => {
      if (!done) {
        done = true;
        if (timer) {
          clearTimeout(timer);
        }
        resolve(r);
      }
    };
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const child = spawn(gitBinary, args, { cwd, env, windowsHide: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill();
          finish({ code: -1, stdout: Buffer.concat(out).toString(encoding), stderr: `Timed out after ${Math.round(opts.timeoutMs! / 1000)} s` });
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', e => finish({ code: -1, stdout: '', stderr: e.message }));
    child.on('close', code =>
      finish({ code: code ?? -1, stdout: Buffer.concat(out).toString(encoding), stderr: Buffer.concat(err).toString('utf8') }),
    );
    child.stdin.on('error', () => undefined);
    child.stdin.end(Buffer.from(opts.input ?? '', encoding));
  });
}

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict' | 'untracked';

export interface Change {
  /** Path relative to the repository root, with forward slashes. */
  path: string;
  /** Previous path of a renamed file. */
  origPath?: string;
  kind: ChangeKind;
  /** Index status letter ('.' when unchanged). */
  x: string;
  /** Working tree status letter ('.' when unchanged). */
  y: string;
  /** The file's blob in HEAD. */
  headOid?: string;
}

export interface RepoStatus {
  branch?: string;
  detached: boolean;
  oid?: string;
  upstream?: string;
  /** The branch tracks a remote branch that no longer exists. */
  upstreamGone: boolean;
  ahead: number;
  behind: number;
  merging: boolean;
  rebasing: boolean;
  changes: Change[];
  error?: string;
}

export function emptyStatus(): RepoStatus {
  return { detached: false, upstreamGone: false, ahead: 0, behind: 0, merging: false, rebasing: false, changes: [] };
}

function afterSpaces(s: string, n: number): string {
  let idx = -1;
  for (let i = 0; i < n; i++) {
    idx = s.indexOf(' ', idx + 1);
    if (idx < 0) {
      return '';
    }
  }
  return s.slice(idx + 1);
}

function kindOf(x: string, y: string): ChangeKind {
  if (x === 'R' || y === 'R') {
    return 'renamed';
  }
  if (x === 'A' || y === 'A' || x === 'C' || y === 'C') {
    return 'added';
  }
  if (x === 'D' || y === 'D') {
    return 'deleted';
  }
  return 'modified';
}

/** Parses the output of `git status --porcelain=v2 --branch -z`. */
export function parseStatus(out: string): RepoStatus {
  const st = emptyStatus();
  const tokens = out.split('\0');
  let sawAheadBehind = false;
  for (let i = 0; i < tokens.length; i++) {
    const e = tokens[i];
    if (!e) {
      continue;
    }
    if (e.startsWith('# ')) {
      const sp = e.indexOf(' ', 2);
      const key = e.slice(2, sp);
      const value = e.slice(sp + 1);
      if (key === 'branch.oid') {
        st.oid = value === '(initial)' ? undefined : value;
      } else if (key === 'branch.head') {
        if (value === '(detached)') {
          st.detached = true;
        } else {
          st.branch = value;
        }
      } else if (key === 'branch.upstream') {
        st.upstream = value;
      } else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          sawAheadBehind = true;
          st.ahead = Number(m[1]);
          st.behind = Number(m[2]);
        }
      }
      continue;
    }
    const type = e[0];
    if (type === '1') {
      const x = e[2];
      const y = e[3];
      if (x === 'A' && y === 'D') {
        continue; // added, then deleted again: nothing to commit
      }
      st.changes.push({ path: afterSpaces(e, 8), kind: kindOf(x, y), x, y, headOid: e.split(' ', 7)[6] });
    } else if (type === '2') {
      const x = e[2];
      const y = e[3];
      const orig = tokens[++i];
      const kind = kindOf(x, y);
      st.changes.push({ path: afterSpaces(e, 9), origPath: kind === 'renamed' ? orig : undefined, kind, x, y, headOid: e.split(' ', 7)[6] });
    } else if (type === 'u') {
      st.changes.push({ path: afterSpaces(e, 10), kind: 'conflict', x: e[2], y: e[3] });
    } else if (type === '?') {
      st.changes.push({ path: e.slice(2), kind: 'untracked', x: '?', y: '?' });
    }
  }
  st.upstreamGone = !!st.upstream && !sawAheadBehind;
  return st;
}

/** Resolves the real .git directory; `.git` is a file in worktrees and submodules. */
export async function resolveGitDir(root: string): Promise<string> {
  const dotGit = path.join(root, '.git');
  try {
    const stat = await fs.promises.stat(dotGit);
    if (stat.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(await fs.promises.readFile(dotGit, 'utf8'));
      if (m) {
        return path.resolve(root, m[1].trim());
      }
    }
  } catch {
    // fall through
  }
  return dotGit;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function getStatus(root: string, gitDir: string): Promise<RepoStatus> {
  const r = await git(root, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
  if (r.code !== 0) {
    const st = emptyStatus();
    st.error = (r.stderr || r.stdout).trim() || `git status failed (${r.code})`;
    return st;
  }
  const st = parseStatus(r.stdout);
  const [merging, rebaseMerge, rebaseApply] = await Promise.all([
    exists(path.join(gitDir, 'MERGE_HEAD')),
    exists(path.join(gitDir, 'rebase-merge')),
    exists(path.join(gitDir, 'rebase-apply')),
  ]);
  st.merging = merging;
  st.rebasing = rebaseMerge || rebaseApply;
  return st;
}

/**
 * Finds every directory containing a `.git` entry, at most maxDepth levels below root.
 * Keeps looking inside repositories, because a repository can contain other repositories.
 */
export async function discoverRepos(root: string, maxDepth: number, ignored: Set<string>): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some(e => e.name === '.git')) {
      found.push(dir);
    }
    if (depth >= maxDepth) {
      return;
    }
    await Promise.all(
      entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.') && !ignored.has(e.name))
        .map(e => walk(path.join(dir, e.name), depth + 1)),
    );
  };
  await walk(root, 0);
  return found.sort((a, b) => a.localeCompare(b));
}

export class Limiter {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly max: number) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.queue.shift()?.();
          });
      };
      if (this.active < this.max) {
        start();
      } else {
        this.queue.push(start);
      }
    });
  }
}

export function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const limiter = new Limiter(Math.max(1, limit));
  return Promise.all(items.map(i => limiter.run(() => fn(i))));
}

const PATHSPEC_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/**
 * Commits exactly the given changes, whatever else is staged (like IntelliJ, the staging area
 * is not part of the workflow). While a merge is in progress Git cannot commit a subset, so
 * the given changes are staged and the merge is concluded with everything that is staged.
 */
export async function commitChanges(root: string, message: string, changes: Change[], merging: boolean): Promise<GitResult> {
  const toAdd: string[] = [];
  const toCommit: string[] = [];
  for (const c of changes) {
    toCommit.push(c.path);
    if (c.origPath) {
      toCommit.push(c.origPath);
    }
    // A fully staged change has nothing left to add, and a staged deletion or the old name
    // of a staged rename cannot be added at all.
    if (c.kind === 'untracked' || c.y !== '.') {
      toAdd.push(c.path);
      if (c.origPath && c.y === 'R') {
        toAdd.push(c.origPath);
      }
    }
  }
  if (toAdd.length) {
    const add = await git(root, ['add', '-A', ...PATHSPEC_STDIN], { input: toAdd.join('\0'), literal: true });
    if (add.code !== 0) {
      return add;
    }
  }
  if (merging) {
    return git(root, ['commit', '-m', message]);
  }
  return git(root, ['commit', '-m', message, '--only', ...PATHSPEC_STDIN], { input: toCommit.join('\0'), literal: true });
}

export interface RollbackResult extends GitResult {
  /** Files that Git cannot restore away: the caller deletes them (to the trash). */
  toDelete: string[];
}

/** Returns the given changes to their state in HEAD. */
export async function rollbackChanges(root: string, changes: Change[]): Promise<RollbackResult> {
  const toDelete: string[] = [];
  const toReset: string[] = [];
  const toCheckout: string[] = [];
  for (const c of changes) {
    if (c.kind === 'untracked') {
      toDelete.push(c.path);
    } else if (c.kind === 'added') {
      toReset.push(c.path); // becomes unversioned again; the file itself is kept
    } else if (c.kind === 'renamed' && c.origPath) {
      toReset.push(c.path, c.origPath);
      toCheckout.push(c.origPath);
      toDelete.push(c.path);
    } else {
      toCheckout.push(c.path);
    }
  }
  if (toReset.length) {
    const r = await git(root, ['reset', '-q', ...PATHSPEC_STDIN], { input: toReset.join('\0'), literal: true });
    if (r.code !== 0) {
      return { ...r, toDelete: [] };
    }
  }
  if (toCheckout.length) {
    const r = await git(root, ['checkout', 'HEAD', ...PATHSPEC_STDIN], { input: toCheckout.join('\0'), literal: true });
    if (r.code !== 0) {
      return { ...r, toDelete: [] };
    }
  }
  return { code: 0, stdout: '', stderr: '', toDelete };
}

/** The last lines of what Git printed: enough to explain a failure. */
export function errorText(r: GitResult, lines = 8): string {
  const text = (r.stderr.trim() || r.stdout.trim() || `git exited with code ${r.code}`).split(/\r?\n/);
  return text.slice(-lines).join('\n');
}

// ---------------------------------------------------------------------------- blocks of changed lines

/** One block of changed lines of a file, from a diff without context lines. */
export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** The removed (-) and added (+) lines, with their marker, byte for byte (latin1). */
  lines: string[];
}

export interface FileDiff {
  path: string;
  /** The lines of the diff before the first hunk, as Git printed them. */
  header: string[];
  hunks: Hunk[];
}

/** A file with more blocks than this is handled as a whole. */
const MAX_HUNKS = 400;

function decodeDiffPath(raw: string): string {
  let s = raw.replace(/\t$/, '');
  if (s.startsWith('"') && s.endsWith('"')) {
    const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' };
    s = s
      .slice(1, -1)
      .replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (escapes[c] ?? c)));
  }
  return Buffer.from(s.replace(/^b\//, ''), 'latin1').toString('utf8');
}

/** Parses `git diff -U0` output (read as latin1). Binary files and files with very many blocks are left out. */
export function parseDiff(out: string): Map<string, FileDiff> {
  const result = new Map<string, FileDiff>();
  let file: FileDiff | undefined;
  let hunk: Hunk | undefined;
  let binary = false;
  const flush = () => {
    if (file && file.path && !binary && file.hunks.length <= MAX_HUNKS) {
      result.set(file.path, file);
    }
  };
  for (const line of out.split('\n')) {
    const c = line[0];
    if (hunk && (c === '+' || c === '-' || c === '\\')) {
      hunk.lines.push(line);
      continue;
    }
    hunk = undefined;
    if (line.startsWith('diff --git ')) {
      flush();
      file = { path: '', header: [line], hunks: [] };
      binary = false;
      continue;
    }
    if (!file) {
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      hunk = { oldStart: Number(m[1]), oldLines: Number(m[2] ?? 1), newStart: Number(m[3]), newLines: Number(m[4] ?? 1), lines: [] };
      file.hunks.push(hunk);
    } else if (file.hunks.length === 0 && line !== '') {
      if (line.startsWith('+++ ')) {
        file.path = decodeDiffPath(line.slice(4));
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        binary = true;
      }
      file.header.push(line);
    }
  }
  flush();
  return result;
}

/** The blocks of changed lines of every modified text file: working tree against HEAD. */
export async function getDiffs(root: string): Promise<Map<string, FileDiff>> {
  const r = await git(
    root,
    ['-c', 'core.quotepath=off', '--no-optional-locks', 'diff', 'HEAD', '-U0', '--no-color', '--no-ext-diff', '--no-textconv',
     '--no-renames', '--ignore-submodules', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=M'],
    { binary: true },
  );
  return r.code === 0 ? parseDiff(r.stdout) : new Map();
}

/**
 * Where a block sits in the HEAD version of the file, as positions between lines: position n is
 * just before line n. Two blocks whose intervals overlap or touch would be one block in a diff.
 */
export function hunkInterval(h: Hunk): { s: number; e: number } {
  const s = h.oldLines ? h.oldStart : h.oldStart + 1;
  return { s, e: s + h.oldLines };
}

export function hunkSignature(h: Hunk): string {
  return crypto.createHash('sha1').update(h.lines.join('\n'), 'latin1').digest('hex').slice(0, 16);
}

/** A patch (latin1) that applies just the given blocks of a file to its HEAD version. */
export function buildPatch(diff: FileDiff, hunks: Hunk[]): string {
  const out = [...diff.header];
  let delta = 0;
  for (const h of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    // In a diff without context an insertion names the line it follows, a deletion the line it leaves behind.
    const newStart = h.oldLines === 0 ? h.oldStart + 1 + delta : h.newLines === 0 ? h.oldStart - 1 + delta : h.oldStart + delta;
    out.push(`@@ -${h.oldStart},${h.oldLines} +${newStart},${h.newLines} @@`, ...h.lines);
    delta += h.newLines - h.oldLines;
  }
  return out.join('\n') + '\n';
}

/** The text that results from applying the given blocks to the HEAD version of a file. For display. */
export function applyHunks(base: string, hunks: Hunk[]): string {
  const lines = base.split('\n');
  for (const h of [...hunks].sort((a, b) => b.oldStart - a.oldStart)) {
    const added = h.lines.filter(l => l[0] === '+').map(l => l.slice(1));
    if (h.oldLines === 0) {
      lines.splice(h.oldStart, 0, ...added);
    } else {
      lines.splice(h.oldStart - 1, h.oldLines, ...added);
    }
  }
  return lines.join('\n');
}

/**
 * Commits whole files together with single blocks of other files. The commit is prepared in a
 * private index (HEAD, plus the whole files, plus the blocks), so nothing else that is staged
 * gets in, and the hooks run as for any commit.
 */
export async function commitWithHunks(
  root: string,
  gitDir: string,
  message: string,
  whole: Change[],
  partial: { diff: FileDiff; hunks: Hunk[] }[],
): Promise<GitResult> {
  const index = path.join(gitDir, `multirepo-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    let r = await git(root, ['read-tree', 'HEAD'], { env });
    if (r.code !== 0) {
      return r;
    }
    const paths = whole.flatMap(c => (c.origPath ? [c.path, c.origPath] : [c.path]));
    if (paths.length) {
      r = await git(root, ['add', '-A', ...PATHSPEC_STDIN], { env, input: paths.join('\0'), literal: true });
      if (r.code !== 0) {
        return r;
      }
    }
    const patch = partial.map(p => buildPatch(p.diff, p.hunks)).join('');
    r = await git(root, ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-'], { env, input: patch, binary: true });
    if (r.code !== 0) {
      return r;
    }
    r = await git(root, ['commit', '-m', message], { env });
    if (r.code === 0) {
      // The real index still describes these files as they were before the commit.
      const touched = [...paths, ...partial.map(p => p.diff.path)];
      await git(root, ['reset', '-q', ...PATHSPEC_STDIN], { input: touched.join('\0'), literal: true });
    }
    return r;
  } finally {
    await fs.promises.rm(index, { force: true });
    await fs.promises.rm(index + '.lock', { force: true });
  }
}
