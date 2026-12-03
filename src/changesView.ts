import * as path from 'path';
import * as vscode from 'vscode';
import { ChangelistStore, fileKey } from './changelists';
import { Change, ChangeKind, FileDiff, Hunk } from './git';
import { Repo, RepoManager } from './model';

/** A changelist id, or UNVERSIONED. */
export type Group = string;
export const UNVERSIONED = 'unversioned';
const DRAG_MIME = 'application/vnd.code.tree.multirepogit.changes';
export type ViewMode = 'tree' | 'list';

export interface GroupNode {
  type: 'group';
  group: Group;
}
export interface RepoNode {
  type: 'repo';
  group?: Group;
  repo: Repo;
}
export interface DirNode {
  type: 'dir';
  group: Group;
  repo: Repo;
  /** Full path of the folder, relative to the repository. */
  path: string;
  label: string;
  children: (DirNode | FileNode)[];
}
/** A file's changes in one group. A file with changes in two changelists has two nodes. */
export interface FileNode {
  type: 'file';
  group: Group;
  repo: Repo;
  change: Change;
}
export type Node = GroupNode | RepoNode | DirNode | FileNode;

/** What to commit of one file. */
export interface Selection {
  change: Change;
  /** Only the file's changes in these changelists; the whole file when not set. */
  lists?: string[];
}

export const DECORATION_SCHEME = 'multirepo-git-change';

const DECORATIONS: Record<ChangeKind, { badge: string; color: string; label: string }> = {
  modified: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground', label: 'Modified' },
  added: { badge: 'A', color: 'gitDecoration.addedResourceForeground', label: 'Added' },
  deleted: { badge: 'D', color: 'gitDecoration.deletedResourceForeground', label: 'Deleted' },
  renamed: { badge: 'R', color: 'gitDecoration.renamedResourceForeground', label: 'Renamed' },
  conflict: { badge: '!', color: 'gitDecoration.conflictingResourceForeground', label: 'Conflict' },
  untracked: { badge: 'U', color: 'gitDecoration.untrackedResourceForeground', label: 'Unversioned' },
};

/** Colours and badges the files of the changes tree by their status. */
export class ChangeDecorations implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== DECORATION_SCHEME) {
      return undefined;
    }
    const d = DECORATIONS[uri.query as ChangeKind];
    return d ? { badge: d.badge, color: new vscode.ThemeColor(d.color), tooltip: d.label } : undefined;
  }
}

const tickKey = (repo: Repo, change: Change, group: Group) => `${fileKey(repo, change)}\0${group}`;
const plural = (n: number, word: string, many = word + 's') => `${n} ${n === 1 ? word : many}`;

export class ChangesProvider implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];
  private dragged: FileNode[] = [];
  /** Called when files are dropped on a changelist. */
  onMove: (files: FileNode[], listId: string) => void = () => undefined;

  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly selectionChanged = new vscode.EventEmitter<void>();
  /** Fires when the set of changes ticked for commit may have changed. */
  readonly onDidChangeSelection = this.selectionChanged.event;

  /** Explicit ticks. Without one, exactly the changes of the active changelist are included. */
  private readonly overrides = new Map<string, boolean>();
  mode: ViewMode;

  constructor(
    private readonly manager: RepoManager,
    private readonly store: ChangelistStore,
    private readonly memento: vscode.Memento,
  ) {
    this.mode = memento.get<ViewMode>('viewMode', 'tree');
    void vscode.commands.executeCommand('setContext', 'multirepoGit.viewMode', this.mode);
    const refresh = () => {
      this.emitter.fire(undefined);
      this.selectionChanged.fire();
    };
    manager.onDidChange(() => {
      this.syncNow();
      refresh();
    });
    store.onDidChange(refresh);
  }

  /** Assigns changes that appeared since the last status to their changelists. */
  syncNow(): void {
    this.store.sync(this.manager.repos, this.manager.scanned);
    this.prune();
  }

  /** The groups a file has changes in: Unversioned Files, or one or more changelists. */
  groupsOf(repo: Repo, change: Change): Group[] {
    return change.kind === 'untracked' ? [UNVERSIONED] : this.store.listsOf(fileKey(repo, change));
  }

  private inGroup(repo: Repo, change: Change, group: Group): boolean {
    return this.groupsOf(repo, change).includes(group);
  }

  /** The blocks of a file that belong to the given changelists. Undefined when the file's diff is not known (any more). */
  hunksOf(repo: Repo, change: Change, lists: string[]): { diff: FileDiff; hunks: Hunk[] } | undefined {
    const diff = repo.diffs.get(change.path);
    const hunkLists = this.store.hunkLists(fileKey(repo, change));
    if (!diff || !hunkLists || hunkLists.length !== diff.hunks.length) {
      return undefined;
    }
    return { diff, hunks: diff.hunks.filter((_, i) => lists.includes(hunkLists[i])) };
  }

  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    this.dragged = source.flatMap(n => this.filesUnder(n));
    data.set(DRAG_MIME, new vscode.DataTransferItem(this.dragged.length));
  }

  handleDrop(target: Node | undefined, data: vscode.DataTransfer): void {
    const group = target?.group;
    if (data.get(DRAG_MIME) && group && group !== UNVERSIONED && this.dragged.length) {
      this.onMove(this.dragged, group);
    }
    this.dragged = [];
  }

  setMode(mode: ViewMode): void {
    this.mode = mode;
    void this.memento.update('viewMode', mode);
    void vscode.commands.executeCommand('setContext', 'multirepoGit.viewMode', mode);
    this.emitter.fire(undefined);
  }

  isIncluded(repo: Repo, change: Change, group: Group): boolean {
    return this.overrides.get(tickKey(repo, change, group)) ?? group === this.store.activeId;
  }

  /** What is ticked for commit, per repository. */
  included(): Map<Repo, Selection[]> {
    const result = new Map<Repo, Selection[]>();
    for (const repo of this.manager.repos) {
      const picked: Selection[] = [];
      for (const change of repo.status.changes) {
        const groups = this.groupsOf(repo, change);
        const ticked = groups.filter(g => this.isIncluded(repo, change, g));
        if (ticked.length) {
          picked.push(ticked.length === groups.length ? { change } : { change, lists: ticked });
        }
      }
      if (picked.length) {
        result.set(repo, picked);
      }
    }
    return result;
  }

  /** Number of changed, versioned files in all repositories. */
  changeCount(): number {
    return this.manager.repos.reduce((n, r) => n + r.status.changes.filter(c => c.kind !== 'untracked').length, 0);
  }

  setChecked(nodes: readonly Node[], checked: boolean): void {
    for (const node of nodes) {
      for (const f of this.filesUnder(node)) {
        this.overrides.set(tickKey(f.repo, f.change, f.group), checked);
      }
    }
    this.emitter.fire(undefined);
    this.selectionChanged.fire();
  }

  /** Forgets ticks of changes that no longer exist. */
  private prune(): void {
    if (!this.overrides.size) {
      return;
    }
    const live = new Set<string>();
    for (const repo of this.manager.repos) {
      for (const c of repo.status.changes) {
        for (const g of this.groupsOf(repo, c)) {
          live.add(tickKey(repo, c, g));
        }
      }
    }
    for (const k of this.overrides.keys()) {
      if (!live.has(k)) {
        this.overrides.delete(k);
      }
    }
  }

  filesUnder(node: Node): FileNode[] {
    switch (node.type) {
      case 'file':
        return [node];
      case 'dir':
        return node.children.flatMap(c => this.filesUnder(c));
      case 'repo':
        return node.repo.status.changes.flatMap(change =>
          this.groupsOf(node.repo, change)
            .filter(g => !node.group || g === node.group)
            .map(group => ({ type: 'file' as const, group, repo: node.repo, change })),
        );
      case 'group':
        return this.reposOf(node.group).flatMap(repo => this.filesUnder({ type: 'repo', group: node.group, repo }));
    }
  }

  private reposOf(group: Group): Repo[] {
    return this.manager.repos.filter(r => r.status.changes.some(c => this.inGroup(r, c, group)));
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const lists = this.store.ordered().map(l => l.id);
      // With nothing but an empty default list there is nothing to show.
      const shown = lists.length > 1 ? lists : lists.filter(g => this.reposOf(g).length);
      const groups = this.reposOf(UNVERSIONED).length ? [...shown, UNVERSIONED] : shown;
      return groups.map(group => ({ type: 'group', group }));
    }
    if (node.type === 'group') {
      return this.reposOf(node.group).map(repo => ({ type: 'repo', group: node.group, repo }));
    }
    if (node.type === 'repo') {
      const group = node.group ?? this.store.activeId;
      const changes = node.repo.status.changes.filter(c => this.inGroup(node.repo, c, group)).sort((a, b) => a.path.localeCompare(b.path));
      return this.mode === 'list'
        ? changes.map(change => ({ type: 'file', group, repo: node.repo, change }))
        : buildTree(node.repo, group, changes);
    }
    if (node.type === 'dir') {
      return node.children;
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const files = this.filesUnder(node);
    const checked = files.length > 0 && files.every(f => this.isIncluded(f.repo, f.change, f.group));
    const checkboxState = checked ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;

    if (node.type === 'group') {
      const list = this.store.get(node.group);
      const active = node.group === this.store.activeId;
      const name = node.group === UNVERSIONED ? 'Unversioned Files' : (list?.name ?? '?');
      const item = new vscode.TreeItem(
        // The highlight makes the active changelist stand out, as bold type does in IntelliJ.
        active ? { label: name, highlights: [[0, name.length]] } : name,
        !files.length
          ? vscode.TreeItemCollapsibleState.None
          : active
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `g|${node.group}`;
      const count = files.length
        ? `${plural(files.length, 'file')} in ${plural(this.reposOf(node.group).length, 'repository', 'repositories')}`
        : 'empty';
      item.description = active ? `active  ·  ${count}` : count;
      item.contextValue = !list ? 'unversioned' : 'changelist' + (list.id === 'default' ? '.default' : '') + (active ? '.active' : '');
      item.checkboxState = checkboxState;
      return item;
    }

    if (node.type === 'repo') {
      const item = new vscode.TreeItem(node.repo.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `r|${node.group}|${node.repo.root}`;
      item.iconPath = new vscode.ThemeIcon('repo');
      item.description = `${repoSummary(node.repo)}  ${plural(files.length, 'file')}`;
      item.tooltip = node.repo.root;
      item.contextValue = 'repo';
      item.checkboxState = checkboxState;
      return item;
    }

    if (node.type === 'dir') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `d|${node.group}|${node.repo.root}|${node.path}`;
      item.iconPath = vscode.ThemeIcon.Folder;
      item.resourceUri = node.repo.fileUri(node.path);
      item.contextValue = 'dir';
      item.checkboxState = checkboxState;
      return item;
    }

    const { repo, change } = node;
    const abs = path.join(repo.root, change.path);
    const item = new vscode.TreeItem(path.posix.basename(change.path), vscode.TreeItemCollapsibleState.None);
    item.id = `f|${node.group}|${repo.root}|${change.path}`;
    // A private scheme, so that the status colour comes from this extension and does not depend
    // on whether the built-in Git extension has opened the repository. The file icon still
    // follows the file name.
    // Uri.file builds the path for each platform (POSIX paths already start with '/'), so it
    // never begins with '//', which a URI without an authority may not have.
    item.resourceUri = vscode.Uri.file(abs).with({ scheme: DECORATION_SCHEME, query: change.kind });
    const dir = path.posix.dirname(change.path);
    const parts: string[] = [];
    if (this.mode === 'list' && dir !== '.') {
      parts.push(dir);
    }
    if (change.origPath) {
      parts.push(`← ${change.origPath}`);
    }
    // A file that also has changes in other changelists: say how much of it is here.
    const hunkLists = this.store.hunkLists(fileKey(repo, change));
    const here = hunkLists?.filter(l => l === node.group).length ?? 0;
    const split = !!hunkLists && here > 0 && here < hunkLists.length;
    if (split) {
      parts.push(`${here} of ${plural(hunkLists.length, 'change')}`);
    }
    item.description = parts.join('  ') || undefined;
    item.tooltip = `${abs}\n${DECORATIONS[change.kind].label}${split ? `\nThe other changes of this file are in other changelists.` : ''}`;
    item.contextValue = 'file';
    item.checkboxState = checkboxState;
    item.command = { command: 'multirepoGit.openChange', title: 'Show Diff', arguments: [node] };
    return item;
  }
}

export function repoSummary(repo: Repo): string {
  const s = repo.status;
  if (s.error) {
    return 'error';
  }
  let text = repo.branchLabel;
  if (s.ahead) {
    text += ` ↑${s.ahead}`;
  }
  if (s.behind) {
    text += ` ↓${s.behind}`;
  }
  if (s.merging) {
    text += ' (merging)';
  }
  if (s.rebasing) {
    text += ' (rebasing)';
  }
  return text;
}

interface Trie {
  dirs: Map<string, Trie>;
  files: Change[];
}

function buildTree(repo: Repo, group: Group, changes: Change[]): (DirNode | FileNode)[] {
  const root: Trie = { dirs: new Map(), files: [] };
  for (const change of changes) {
    const segments = change.path.split('/');
    segments.pop();
    let t = root;
    for (const s of segments) {
      let next = t.dirs.get(s);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        t.dirs.set(s, next);
      }
      t = next;
    }
    t.files.push(change);
  }
  const toNodes = (t: Trie, prefix: string): (DirNode | FileNode)[] => {
    const dirs: DirNode[] = [];
    for (let [name, child] of [...t.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      // Show a chain of folders that hold nothing but one more folder as a single row.
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [onlyName, only] = [...child.dirs][0];
        name += '/' + onlyName;
        child = only;
      }
      const dirPath = prefix + name;
      dirs.push({ type: 'dir', group, repo, path: dirPath, label: name, children: toNodes(child, dirPath + '/') });
    }
    const files: FileNode[] = t.files.map(change => ({ type: 'file', group, repo, change }));
    return [...dirs, ...files];
  };
  return toNodes(root, '');
}

/** The flat list of every repository of the workspace, changed or not. */
export class RepositoriesProvider implements vscode.TreeDataProvider<RepoNode> {
  private readonly emitter = new vscode.EventEmitter<RepoNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly manager: RepoManager) {
    manager.onDidChange(() => this.emitter.fire(undefined));
  }

  getChildren(node?: RepoNode): RepoNode[] {
    return node ? [] : this.manager.repos.map(repo => ({ type: 'repo', repo }));
  }

  getTreeItem(node: RepoNode): vscode.TreeItem {
    const { repo } = node;
    const n = repo.status.changes.length;
    const item = new vscode.TreeItem(repo.name, vscode.TreeItemCollapsibleState.None);
    item.id = repo.root;
    item.description = repoSummary(repo) + (n ? `  •  ${n} changed` : '');
    item.tooltip = repo.status.error ? `${repo.root}\n${repo.status.error}` : repo.root;
    item.iconPath = new vscode.ThemeIcon(
      repo.status.error ? 'warning' : 'repo',
      n ? new vscode.ThemeColor('gitDecoration.modifiedResourceForeground') : undefined,
    );
    item.contextValue = 'repo';
    return item;
  }
}
