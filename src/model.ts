import * as path from 'path';
import * as vscode from 'vscode';
import { discoverRepos, emptyStatus, FileDiff, getDiffs, getStatus, Limiter, RepoStatus, resolveGitDir } from './git';

export class Repo {
  status: RepoStatus = emptyStatus();
  /** The blocks of changed lines of the modified text files, by path. */
  diffs = new Map<string, FileDiff>();
  gitDir: string;
  /** Paths (relative, with a trailing slash) of other repositories inside this one. */
  nested: string[] = [];
  /** The status has been read successfully at least once. */
  loaded = false;
  /** An operation that temporarily moves local changes away (an update) is running. */
  busy = false;

  constructor(
    readonly root: string,
    readonly name: string,
  ) {
    this.gitDir = path.join(root, '.git');
  }

  fileUri(relPath: string): vscode.Uri {
    return vscode.Uri.file(path.join(this.root, relPath));
  }

  get branchLabel(): string {
    const s = this.status;
    if (s.detached) {
      return s.oid ? `detached @ ${s.oid.slice(0, 8)}` : 'detached';
    }
    return s.branch ?? '?';
  }
}

const isWindows = process.platform === 'win32';
const norm = (p: string) => (isWindows ? p.toLowerCase() : p);

export class RepoManager implements vscode.Disposable {
  repos: Repo[] = [];
  scanned = false;

  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires, coalesced, whenever the repository list or any repository's status changed. */
  readonly onDidChange = this.changed.event;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly statusLimiter = new Limiter(8);
  private readonly inFlight = new Map<Repo, Promise<void>>();
  private readonly dirty = new Set<Repo>();
  private readonly timers = new Map<Repo, NodeJS.Timeout>();
  private fireTimer: NodeJS.Timeout | undefined;
  private byRoot = new Map<string, Repo>();
  private rootsLongestFirst: Repo[] = [];
  private ignoredSegment: RegExp | undefined;
  private lastFullRefresh = 0;

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**');
    const onFs = (uri: vscode.Uri) => this.onFileEvent(uri);
    this.disposables.push(
      this.changed,
      watcher,
      watcher.onDidChange(onFs),
      watcher.onDidCreate(onFs),
      watcher.onDidDelete(onFs),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.scan()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('multirepoGit.scanDepth') || e.affectsConfiguration('multirepoGit.ignoredFolders')) {
          void this.scan();
        }
      }),
      vscode.window.onDidChangeWindowState(s => {
        // Safety net for changes the file watcher did not report (for example made while
        // the window was in the background and the watcher excluded the path).
        if (s.focused && Date.now() - this.lastFullRefresh > 15_000) {
          void this.refreshAll();
        }
      }),
    );
  }

  dispose(): void {
    for (const t of this.timers.values()) {
      clearTimeout(t);
    }
    if (this.fireTimer) {
      clearTimeout(this.fireTimer);
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }

  /** Finds the repositories of the workspace and loads their status. */
  async scan(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('multirepoGit');
    const depth = cfg.get<number>('scanDepth', 4);
    const ignored = new Set(cfg.get<string[]>('ignoredFolders', []));
    this.ignoredSegment = ignored.size
      ? new RegExp(`[\\\\/](?:${[...ignored].map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[\\\\/]`, isWindows ? 'i' : '')
      : undefined;

    const folders = vscode.workspace.workspaceFolders ?? [];
    const repos: Repo[] = [];
    const seen = new Set<string>();
    for (const folder of folders) {
      if (folder.uri.scheme !== 'file') {
        continue;
      }
      const base = folder.uri.fsPath;
      for (const root of await discoverRepos(base, depth, ignored)) {
        if (seen.has(norm(root))) {
          continue;
        }
        seen.add(norm(root));
        const rel = path.relative(base, root).split(path.sep).join('/');
        let name = rel || folder.name;
        if (folders.length > 1 && rel) {
          name = `${folder.name}/${rel}`;
        }
        // Keep the object (and its last known status) of a repository we already know.
        const known = this.byRoot.get(norm(root));
        repos.push(known && known.name === name ? known : new Repo(root, name));
      }
    }
    repos.sort((a, b) => a.name.localeCompare(b.name));
    for (const repo of repos) {
      const prefix = norm(repo.root) + path.sep;
      repo.nested = repos
        .filter(o => o !== repo && norm(o.root).startsWith(prefix))
        .map(o => path.relative(repo.root, o.root).split(path.sep).join('/') + '/');
      repo.gitDir = await resolveGitDir(repo.root);
    }
    this.repos = repos;
    this.byRoot = new Map(repos.map(r => [norm(r.root), r]));
    this.rootsLongestFirst = [...repos].sort((a, b) => b.root.length - a.root.length);
    await this.refreshAll();
    this.scanned = true;
    this.fire();
  }

  async refreshAll(): Promise<void> {
    this.lastFullRefresh = Date.now();
    await Promise.all(this.repos.map(r => this.refresh(r)));
  }

  /** Reloads one repository's status. Calls made while a reload runs are folded into one more reload. */
  refresh(repo: Repo): Promise<void> {
    const running = this.inFlight.get(repo);
    if (running) {
      this.dirty.add(repo);
      return running;
    }
    const p = this.statusLimiter
      .run(() => this.load(repo))
      .finally(() => {
        this.inFlight.delete(repo);
        if (this.dirty.delete(repo)) {
          void this.refresh(repo);
        }
      });
    this.inFlight.set(repo, p);
    return p;
  }

  private async load(repo: Repo): Promise<void> {
    const status = await getStatus(repo.root, repo.gitDir);
    status.changes = status.changes.filter(c => {
      if (c.path.endsWith('/')) {
        return false; // a nested repository Git reports as one untracked folder
      }
      return !repo.nested.some(n => c.path.startsWith(n) || c.path + '/' === n);
    });
    const diffs = status.changes.some(c => c.kind === 'modified') ? await getDiffs(repo.root) : new Map<string, FileDiff>();
    if (!this.repos.includes(repo)) {
      return;
    }
    repo.status = status;
    repo.diffs = diffs;
    repo.loaded = repo.loaded || !status.error;
    this.fire();
  }

  /** The repository a file belongs to: the innermost one that contains it. */
  repoFor(fsPath: string): Repo | undefined {
    const np = norm(fsPath);
    return this.rootsLongestFirst.find(r => {
      const root = norm(r.root);
      return np.length > root.length && np.startsWith(root) && np[root.length] === path.sep;
    });
  }

  private fire(): void {
    if (this.fireTimer) {
      clearTimeout(this.fireTimer);
    }
    this.fireTimer = setTimeout(() => {
      this.fireTimer = undefined;
      this.changed.fire();
    }, 120);
  }

  private onFileEvent(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') {
      return;
    }
    const p = uri.fsPath;
    const marker = `${path.sep}.git${path.sep}`;
    const idx = p.indexOf(marker);
    let repo: Repo | undefined;
    if (idx >= 0) {
      const inside = p.slice(idx + marker.length);
      if (inside.startsWith('objects') || inside.startsWith('logs') || inside.endsWith('.lock')) {
        return;
      }
      repo = this.byRoot.get(norm(p.slice(0, idx)));
    } else {
      if (this.ignoredSegment?.test(p)) {
        return;
      }
      repo = this.repoFor(p);
    }
    if (repo) {
      this.schedule(repo);
    }
  }

  private schedule(repo: Repo): void {
    const existing = this.timers.get(repo);
    if (existing) {
      clearTimeout(existing);
    }
    this.timers.set(
      repo,
      setTimeout(() => {
        this.timers.delete(repo);
        void this.refresh(repo);
      }, 500),
    );
  }
}
