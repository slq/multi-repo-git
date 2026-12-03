import * as path from 'path';
import * as vscode from 'vscode';
import { ChangelistStore, fileKey } from './changelists';
import { ChangesProvider, FileNode, Node, UNVERSIONED } from './changesView';
import { CommitViewProvider } from './commitView';
import { applyHunks, commitChanges, commitWithHunks, errorText, FileDiff, git, GitOptions, GitResult, Hunk, pool, rollbackChanges } from './git';
import { Repo, RepoManager } from './model';

export const REVISION_SCHEME = 'multirepo-git';

/** Serves a file's content at a Git revision, for the left side of a diff. */
export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly manager: RepoManager,
    private readonly store: ChangelistStore,
  ) {
    // A document that includes the changes of other changelists goes stale as the file is edited.
    const refresh = () => {
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme === REVISION_SCHEME && doc.uri.query.includes('"list"')) {
          this.emitter.fire(doc.uri);
        }
      }
    };
    manager.onDidChange(refresh);
    store.onDidChange(refresh);
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = JSON.parse(uri.query) as { repo: string; ref: string; path: string; list?: string };
    const r = await git(q.repo, ['show', `${q.ref}:${q.path}`], { binary: true });
    if (r.code !== 0) {
      return '';
    }
    let text = r.stdout;
    if (q.list) {
      // HEAD plus the changes of the other changelists: against this, the working file
      // differs by exactly the changes of the one list.
      const repo = this.manager.repos.find(x => x.root === q.repo);
      const diff = repo?.diffs.get(q.path);
      const lists = repo && this.store.hunkLists(fileKey(repo, q.path));
      if (diff && lists && lists.length === diff.hunks.length) {
        text = applyHunks(text, diff.hunks.filter((_, i) => lists[i] !== q.list));
      }
    }
    return Buffer.from(text, 'latin1').toString('utf8');
  }
}

/** A file at a revision; with `list`, with the changes of all other changelists applied on top. */
function revisionUri(repo: Repo, relPath: string, list?: string): vscode.Uri {
  return vscode.Uri.from({ scheme: REVISION_SCHEME, path: '/' + relPath, query: JSON.stringify({ repo: repo.root, ref: 'HEAD', path: relPath, list }) });
}

interface UpdateResult {
  repo: Repo;
  kind: 'updated' | 'upToDate' | 'skipped' | 'failed';
  detail?: string;
}

interface PushTarget {
  repo: Repo;
  /** Set for a branch that has no upstream yet: the remote to create it on. */
  newOn?: string;
}

const plural = (n: number, word: string, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const indent = (text: string) => text.split(/\r?\n/).map(l => '      ' + l).join('\n');

export class Commands {
  constructor(
    private readonly manager: RepoManager,
    private readonly changes: ChangesProvider,
    private readonly store: ChangelistStore,
    private readonly commitView: CommitViewProvider,
    private readonly out: vscode.OutputChannel,
  ) {}

  private cfg<T>(name: string, fallback: T): T {
    return vscode.workspace.getConfiguration('multirepoGit').get<T>(name, fallback);
  }

  private get concurrency(): number {
    return this.cfg('concurrency', 6);
  }

  private get networkTimeout(): number {
    return this.cfg('networkTimeoutSeconds', 300) * 1000;
  }

  private async run(repo: Repo, args: string[], opts: GitOptions = {}): Promise<GitResult> {
    const r = await git(repo.root, args, opts);
    const text = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');
    this.out.appendLine(`[${repo.name}] git ${args.join(' ')}${r.code === 0 ? '' : `  (exit ${r.code})`}${text ? '\n' + indent(text) : ''}`);
    return r;
  }

  private header(title: string): void {
    this.out.appendLine(`\n=== ${title} — ${new Date().toLocaleTimeString()} ===`);
  }

  /** Shows the outcome of an operation; the details are in the output channel. */
  private async report(message: string, failed: boolean): Promise<void> {
    const show = failed ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    if ((await show(message, 'Show Details')) === 'Show Details') {
      this.out.show(true);
    }
  }

  // ---------------------------------------------------------------- update / fetch

  async updateProject(repos: Repo[] = this.manager.repos): Promise<void> {
    if (!repos.length) {
      void vscode.window.showInformationMessage('No Git repositories found in this workspace.');
      return;
    }
    const method = this.cfg<'merge' | 'rebase' | 'branchDefault'>('updateMethod', 'merge');
    this.header(`Update Project (${method})`);
    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Update Project', cancellable: true },
      async (progress, token) => {
        let done = 0;
        return pool(repos, this.concurrency, async repo => {
          const result: UpdateResult = token.isCancellationRequested
            ? { repo, kind: 'skipped', detail: 'cancelled' }
            : await this.updateRepo(repo, method);
          done++;
          progress.report({ increment: 100 / repos.length, message: `${done}/${repos.length}  ${repo.name}` });
          return result;
        });
      },
    );
    await Promise.all(repos.map(r => this.manager.refresh(r)));

    const of = (kind: UpdateResult['kind']) => results.filter(r => r.kind === kind);
    this.out.appendLine('\n--- Summary ---');
    for (const r of of('updated')) {
      this.out.appendLine(`  updated   ${r.repo.name} (${r.repo.branchLabel})\n${indent(r.detail ?? '')}`);
    }
    for (const r of of('failed')) {
      this.out.appendLine(`  FAILED    ${r.repo.name} (${r.repo.branchLabel})\n${indent(r.detail ?? '')}`);
    }
    for (const r of of('skipped')) {
      this.out.appendLine(`  skipped   ${r.repo.name}: ${r.detail}`);
    }
    this.out.appendLine(`  ${plural(of('upToDate').length, 'repository', 'repositories')} already up to date`);

    const parts = [`${of('updated').length} updated`, `${of('upToDate').length} up to date`];
    if (of('skipped').length) {
      parts.push(`${of('skipped').length} skipped`);
    }
    if (of('failed').length) {
      parts.push(`${of('failed').length} failed (${of('failed').map(r => r.repo.name).join(', ')})`);
    }
    void this.report(`Update Project: ${parts.join(', ')}.`, of('failed').length > 0);
  }

  private async updateRepo(repo: Repo, method: 'merge' | 'rebase' | 'branchDefault'): Promise<UpdateResult> {
    await this.manager.refresh(repo);
    const st = repo.status;
    const timeoutMs = this.networkTimeout;
    if (st.error) {
      return { repo, kind: 'failed', detail: st.error };
    }
    if (st.merging || st.rebasing) {
      return { repo, kind: 'skipped', detail: `a ${st.merging ? 'merge' : 'rebase'} is in progress` };
    }
    if (st.detached || !st.upstream || st.upstreamGone) {
      // Nothing to pull into, but keep the remote branches current.
      const hasRemote = (await git(repo.root, ['remote'])).stdout.trim() !== '';
      if (hasRemote) {
        await this.run(repo, ['fetch', '--prune'], { timeoutMs });
      }
      return { repo, kind: 'skipped', detail: st.detached ? 'detached HEAD' : st.upstreamGone ? `tracked branch ${st.upstream} no longer exists` : 'no tracked branch' };
    }
    const before = st.oid;
    const args = ['pull', '--autostash'];
    if (method === 'merge') {
      args.push('--no-rebase', '--no-edit');
    } else if (method === 'rebase') {
      args.push('--rebase');
    }
    // Marked busy so that the changelists keep the files that are stashed away during the pull.
    repo.busy = true;
    let r: GitResult;
    try {
      r = await this.run(repo, args, { timeoutMs });
    } finally {
      repo.busy = false;
    }
    if (r.code !== 0) {
      return { repo, kind: 'failed', detail: errorText(r) };
    }
    const after = (await git(repo.root, ['rev-parse', 'HEAD'])).stdout.trim();
    if (!before || after === before) {
      return { repo, kind: 'upToDate' };
    }
    const [log, files] = await Promise.all([
      git(repo.root, ['log', '--format=%h %s (%an)', '-n', '15', `${before}..${after}`]),
      git(repo.root, ['diff', '--name-only', before, after]),
    ]);
    const count = (await git(repo.root, ['rev-list', '--count', `${before}..${after}`])).stdout.trim();
    const fileCount = files.stdout.split('\n').filter(Boolean).length;
    const more = Number(count) > 15 ? `\n… and ${Number(count) - 15} more` : '';
    // A stash that could not be restored cleanly exits with 0 but leaves conflicts behind.
    const note = /conflict/i.test(r.stdout + r.stderr) ? '\nYour local changes were restored with conflicts: resolve them in the working tree.' : '';
    return { repo, kind: 'updated', detail: `${plural(Number(count), 'commit')}, ${plural(fileCount, 'file')}\n${log.stdout.trim()}${more}${note}` };
  }

  async fetchAll(repos: Repo[] = this.manager.repos): Promise<void> {
    this.header('Fetch');
    const timeoutMs = this.networkTimeout;
    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Fetching…' },
      progress =>
        pool(repos, this.concurrency, async repo => {
          const r = await this.run(repo, ['fetch', '--all', '--prune'], { timeoutMs });
          progress.report({ increment: 100 / repos.length, message: repo.name });
          return { repo, ok: r.code === 0 };
        }),
    );
    await Promise.all(repos.map(r => this.manager.refresh(r)));
    const failed = results.filter(r => !r.ok);
    void this.report(
      failed.length ? `Fetch failed in ${failed.map(f => f.repo.name).join(', ')}.` : `Fetched ${plural(repos.length, 'repository', 'repositories')}.`,
      failed.length > 0,
    );
  }

  // ---------------------------------------------------------------- push

  /** Lets the user choose which repositories to push, like IntelliJ's Push dialog. */
  async pushAll(): Promise<void> {
    type Item = vscode.QuickPickItem & { target: PushTarget };
    const items: Item[] = [];
    for (const repo of this.manager.repos) {
      const st = repo.status;
      if (st.detached || !st.branch || st.error) {
        continue;
      }
      if (st.upstream && !st.upstreamGone) {
        if (st.ahead > 0) {
          items.push({
            label: repo.name,
            description: `${st.branch} → ${st.upstream}`,
            detail: `${plural(st.ahead, 'commit')}${st.behind ? `, ${st.behind} behind: update first` : ''}`,
            picked: st.behind === 0,
            target: { repo },
          });
        }
      } else {
        const remote = await this.defaultRemote(repo);
        if (remote && (await this.hasUnpushedCommits(repo, remote))) {
          items.push({
            label: repo.name,
            description: `${st.branch} → ${remote}/${st.branch}`,
            detail: 'New branch on the remote',
            picked: false,
            target: { repo, newOn: remote },
          });
        }
      }
    }
    if (!items.length) {
      void vscode.window.showInformationMessage('Nothing to push: no repository has unpushed commits.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: 'Push Commits',
      placeHolder: 'Select the repositories to push',
      matchOnDescription: true,
    });
    if (picked?.length) {
      await this.push(picked.map(p => p.target));
    }
  }

  private async defaultRemote(repo: Repo): Promise<string | undefined> {
    const remotes = (await git(repo.root, ['remote'])).stdout.split('\n').map(s => s.trim()).filter(Boolean);
    return remotes.includes('origin') ? 'origin' : remotes[0];
  }

  private async hasUnpushedCommits(repo: Repo, remote: string): Promise<boolean> {
    const r = await git(repo.root, ['rev-list', '--count', 'HEAD', '--not', `--remotes=${remote}`]);
    return r.code === 0 && Number(r.stdout.trim()) > 0;
  }

  private async pushTargetOf(repo: Repo): Promise<PushTarget | undefined> {
    const st = repo.status;
    if (st.detached || !st.branch) {
      return undefined;
    }
    if (st.upstream && !st.upstreamGone) {
      return { repo };
    }
    const remote = await this.defaultRemote(repo);
    return remote ? { repo, newOn: remote } : undefined;
  }

  async push(targets: PushTarget[]): Promise<void> {
    this.header('Push');
    const timeoutMs = this.networkTimeout;
    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Pushing…' },
      progress =>
        pool(targets, this.concurrency, async t => {
          const args = t.newOn ? ['push', '--set-upstream', t.newOn, t.repo.status.branch!] : ['push'];
          const r = await this.run(t.repo, args, { timeoutMs });
          progress.report({ increment: 100 / targets.length, message: t.repo.name });
          return { repo: t.repo, ok: r.code === 0 };
        }),
    );
    await Promise.all(targets.map(t => this.manager.refresh(t.repo)));
    const failed = results.filter(r => !r.ok);
    const ok = results.length - failed.length;
    void this.report(
      failed.length
        ? `Push failed in ${failed.map(f => f.repo.name).join(', ')}${ok ? `; pushed ${plural(ok, 'repository', 'repositories')}` : ''}.`
        : `Pushed ${plural(ok, 'repository', 'repositories')}.`,
      failed.length > 0,
    );
  }

  async pushRepo(repo: Repo): Promise<void> {
    await this.manager.refresh(repo);
    const target = await this.pushTargetOf(repo);
    if (!target) {
      void vscode.window.showWarningMessage(`${repo.name}: nothing to push to (detached HEAD or no remote).`);
      return;
    }
    if (!target.newOn && repo.status.ahead === 0) {
      void vscode.window.showInformationMessage(`${repo.name}: no unpushed commits.`);
      return;
    }
    await this.push([target]);
  }

  // ---------------------------------------------------------------- commit

  async commit(push: boolean): Promise<void> {
    if (!this.changes.included().size) {
      void vscode.window.showWarningMessage('No files are ticked for commit.');
      return;
    }
    let message = this.commitView.message.trim();
    if (!message) {
      message = (await vscode.window.showInputBox({ title: 'Commit', prompt: 'Commit message', ignoreFocusOut: true }))?.trim() ?? '';
      if (!message) {
        return;
      }
    }
    this.header('Commit');
    this.commitView.setBusy(true);
    // Work from the state of the files as they are now, not as they were at the last refresh.
    await Promise.all([...this.changes.included().keys()].map(r => this.manager.refresh(r)));
    this.changes.syncNow();
    const selected = this.changes.included();
    const committed: Repo[] = [];
    const failed: Repo[] = [];
    let files = 0;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Committing…' }, async () => {
        for (const [repo, list] of selected) {
          const whole = list.filter(s => !s.lists).map(s => s.change);
          const partial: { diff: FileDiff; hunks: Hunk[] }[] = [];
          let stale = false;
          for (const s of list.filter(x => x.lists)) {
            if (repo.status.merging) {
              whole.push(s.change); // Git cannot commit a part of the files while merging
              continue;
            }
            const blocks = this.changes.hunksOf(repo, s.change, s.lists!);
            if (!blocks) {
              stale = true;
            } else if (blocks.hunks.length) {
              partial.push(blocks);
            }
          }
          const r: GitResult = stale
            ? { code: 1, stdout: '', stderr: 'A file changed while the commit was prepared. Nothing was committed here: try again.' }
            : partial.length
              ? await commitWithHunks(repo.root, repo.gitDir, message, whole, partial)
              : await commitChanges(repo.root, message, whole, repo.status.merging);
          const text = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');
          this.out.appendLine(`[${repo.name}] commit ${plural(list.length, 'file')}${r.code === 0 ? '' : `  (exit ${r.code})`}\n${indent(text)}`);
          if (r.code === 0) {
            committed.push(repo);
            files += list.length;
          } else {
            failed.push(repo);
          }
        }
      });
      await Promise.all([...selected.keys()].map(r => this.manager.refresh(r)));
    } finally {
      this.commitView.setBusy(false);
    }
    if (failed.length) {
      // The message is kept, so the failed repositories can be committed again.
      void this.report(
        `Commit failed in ${failed.map(r => r.name).join(', ')}${committed.length ? `; committed in ${committed.map(r => r.name).join(', ')}` : ''}.`,
        true,
      );
    } else {
      this.commitView.clearMessage();
      if (!push) {
        void vscode.window.showInformationMessage(`Committed ${plural(files, 'file')} in ${plural(committed.length, 'repository', 'repositories')}.`);
      }
    }
    if (push && committed.length) {
      const targets: PushTarget[] = [];
      for (const repo of committed) {
        const t = await this.pushTargetOf(repo);
        if (t) {
          targets.push(t);
        } else {
          this.out.appendLine(`[${repo.name}] not pushed: detached HEAD or no remote`);
        }
      }
      if (targets.length) {
        await this.push(targets);
      }
    }
  }

  // ---------------------------------------------------------------- files

  async openChange(node: FileNode): Promise<void> {
    const { repo, change } = node;
    const file = repo.fileUri(change.path);
    const name = path.posix.basename(change.path);
    if (change.kind === 'untracked' || change.kind === 'added' || change.kind === 'conflict') {
      await vscode.commands.executeCommand('vscode.open', file, { preview: true });
    } else if (change.kind === 'deleted') {
      await vscode.commands.executeCommand('vscode.open', revisionUri(repo, change.path), { preview: true }, `${name} (deleted)`);
    } else {
      // For a file with changes in several changelists, show only the changes of this one.
      const lists = this.store.hunkLists(fileKey(repo, change));
      const split = !!lists && lists.some(l => l !== node.group) && lists.includes(node.group);
      await vscode.commands.executeCommand(
        'vscode.diff',
        revisionUri(repo, change.origPath ?? change.path, split ? node.group : undefined),
        file,
        split ? `${name} (${this.store.get(node.group)?.name ?? 'changelist'})` : `${name} (HEAD ↔ Working Tree)`,
        { preview: true },
      );
    }
  }

  async openFile(node: FileNode): Promise<void> {
    await vscode.commands.executeCommand('vscode.open', node.repo.fileUri(node.change.path));
  }

  async rollback(node: Node | undefined, selection: readonly Node[] | undefined): Promise<void> {
    const files = this.filesOf(node, selection);
    if (!files.length) {
      return;
    }
    const untracked = files.filter(f => f.change.kind === 'untracked').length;
    const what = files.length === 1 ? `"${path.posix.basename(files[0].change.path)}"` : plural(files.length, 'file');
    const detail =
      (files.length - untracked ? 'Local modifications are discarded and cannot be recovered. ' : '') +
      (untracked ? `${plural(untracked, 'unversioned file')} will be moved to the trash.` : '');
    const answer = await vscode.window.showWarningMessage(`Rollback ${what}?`, { modal: true, detail: detail.trim() }, 'Rollback');
    if (answer !== 'Rollback') {
      return;
    }
    const byRepo = new Map<Repo, FileNode[]>();
    for (const f of files) {
      byRepo.set(f.repo, [...(byRepo.get(f.repo) ?? []), f]);
    }
    this.header('Rollback');
    const failed: string[] = [];
    for (const [repo, list] of byRepo) {
      const r = await rollbackChanges(repo.root, list.map(f => f.change));
      this.out.appendLine(`[${repo.name}] rollback ${plural(list.length, 'file')}${r.code === 0 ? '' : `  (exit ${r.code})\n${indent(errorText(r))}`}`);
      if (r.code !== 0) {
        failed.push(repo.name);
      }
      for (const rel of r.toDelete) {
        try {
          await vscode.workspace.fs.delete(repo.fileUri(rel), { useTrash: true });
        } catch (e) {
          this.out.appendLine(`[${repo.name}] could not delete ${rel}: ${e instanceof Error ? e.message : e}`);
          failed.push(`${repo.name}/${rel}`);
        }
      }
      await this.manager.refresh(repo);
    }
    if (failed.length) {
      void this.report(`Rollback failed for ${failed.join(', ')}.`, true);
    }
  }

  /** The files under the clicked node, or under the whole selection when there is one. */
  private filesOf(node: Node | undefined, selection: readonly Node[] | undefined): FileNode[] {
    const nodes = selection?.length ? selection : node ? [node] : [];
    const seen = new Set<string>();
    return nodes
      .flatMap(n => this.changes.filesUnder(n))
      .filter(f => {
        const k = fileKey(f.repo, f.change);
        return seen.has(k) ? false : (seen.add(k), true);
      });
  }

  // ---------------------------------------------------------------- changelists

  private askListName(title: string, current?: string): Thenable<string | undefined> {
    return vscode.window
      .showInputBox({
        title,
        prompt: 'Changelist name',
        value: current,
        validateInput: v => {
          const name = v.trim();
          if (!name) {
            return 'Enter a name';
          }
          return name !== current && this.store.lists.some(l => l.name === name) ? 'A changelist with this name exists' : undefined;
        },
      })
      .then(v => v?.trim() || undefined);
  }

  async newChangelist(): Promise<void> {
    const name = await this.askListName('New Changelist');
    if (!name) {
      return;
    }
    const activate = 'Set as active: new changes go here';
    const pick = await vscode.window.showQuickPick([activate, `Keep "${this.store.active.name}" active`], { title: `Changelist "${name}"` });
    if (pick) {
      this.store.create(name, pick === activate);
    }
  }

  async renameChangelist(node: Node | undefined): Promise<void> {
    const list = node?.type === 'group' ? this.store.get(node.group) : undefined;
    if (list) {
      const name = await this.askListName('Rename Changelist', list.name);
      if (name) {
        this.store.rename(list.id, name);
      }
    }
  }

  setActiveChangelist(node: Node | undefined): void {
    if (node?.type === 'group') {
      this.store.setActive(node.group);
    }
  }

  deleteChangelist(node: Node | undefined): void {
    if (node?.type === 'group') {
      this.store.remove(node.group);
    }
  }

  async moveToChangelist(node: Node | undefined, selection: readonly Node[] | undefined): Promise<void> {
    const files = this.filesOf(node, selection);
    if (!files.length) {
      return;
    }
    const what = files.length === 1 ? path.posix.basename(files[0].change.path) : plural(files.length, 'file');
    const id = await this.pickList(`Move ${what} to Changelist`);
    if (id) {
      await this.moveFiles(files, id);
    }
  }

  private async pickList(title: string): Promise<string | undefined> {
    type Item = vscode.QuickPickItem & { id?: string };
    const items: Item[] = [
      ...this.store.ordered().map(l => ({ label: l.name, description: l.id === this.store.activeId ? 'active' : undefined, id: l.id })),
      { label: '$(add) New Changelist…' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title });
    if (!pick) {
      return undefined;
    }
    if (pick.id) {
      return pick.id;
    }
    const name = await this.askListName('New Changelist');
    return name ? this.store.create(name, false).id : undefined;
  }

  /** Moves the changed lines at the cursor or in the selection of the active editor to a changelist. */
  async moveLines(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const repo = editor?.document.uri.scheme === 'file' ? this.manager.repoFor(editor.document.uri.fsPath) : undefined;
    if (!editor || !repo) {
      void vscode.window.showInformationMessage('This file is not in a Git repository of the workspace.');
      return;
    }
    if (editor.document.isDirty) {
      await editor.document.save();
    }
    await this.manager.refresh(repo);
    this.changes.syncNow();
    const rel = path.relative(repo.root, editor.document.uri.fsPath).split(path.sep).join('/');
    const change = repo.status.changes.find(c => c.path === rel);
    const diff = repo.diffs.get(rel);
    const lists = change && this.store.hunkLists(fileKey(repo, change));
    if (!change || !diff || !lists || lists.length !== diff.hunks.length) {
      void vscode.window.showInformationMessage(
        change && change.kind !== 'modified'
          ? 'Only a modified file can be split between changelists; move this file as a whole in the Local Changes view.'
          : 'This file has no changed lines.',
      );
      return;
    }
    // Lines are 1-based in the diff. A block that only deletes lines sits between two lines: count both.
    const picked = diff.hunks
      .map((h, i) => ({ i, from: h.newLines ? h.newStart : h.newStart, to: h.newLines ? h.newStart + h.newLines - 1 : h.newStart + 1 }))
      .filter(b => editor.selections.some(s => s.start.line + 1 <= b.to && s.end.line + 1 >= b.from))
      .map(b => b.i);
    if (!picked.length) {
      void vscode.window.showInformationMessage('No changed lines at the cursor.');
      return;
    }
    const current = [...new Set(picked.map(i => this.store.get(lists[i])?.name))].join(', ');
    const id = await this.pickList(`Move ${plural(picked.length, 'change')} (now in ${current}) to Changelist`);
    if (id) {
      this.store.moveHunks(fileKey(repo, change), picked, id);
    }
  }

  /** Moves files to a changelist. Unversioned files are first put under version control, as IntelliJ does. */
  async moveFiles(files: FileNode[], listId: string): Promise<void> {
    const toAdd = new Map<Repo, string[]>();
    for (const f of files) {
      if (f.change.kind === 'untracked') {
        toAdd.set(f.repo, [...(toAdd.get(f.repo) ?? []), f.change.path]);
      }
    }
    this.store.moveFiles(
      files.map(f => ({ key: fileKey(f.repo, f.change), from: f.group === UNVERSIONED ? undefined : f.group })),
      listId,
    );
    for (const [repo, paths] of toAdd) {
      // Intent to add: the file counts as added, but its content is staged only by the commit.
      await this.run(repo, ['add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: paths.join('\0'), literal: true });
      await this.manager.refresh(repo);
    }
  }

  // ---------------------------------------------------------------- branches

  /** Checks a branch out in every repository that has it, like IntelliJ's branch popup. */
  async checkoutBranch(): Promise<void> {
    const repos = this.manager.repos;
    const byBranch = new Map<string, { repos: Repo[]; current: number }>();
    await pool(repos, 16, async repo => {
      for (const name of await this.branchNames(repo)) {
        const entry = byBranch.get(name) ?? { repos: [], current: 0 };
        entry.repos.push(repo);
        if (repo.status.branch === name) {
          entry.current++;
        }
        byBranch.set(name, entry);
      }
    });
    type Item = vscode.QuickPickItem & { name: string };
    const items: Item[] = [...byBranch]
      .sort((a, b) => b[1].repos.length - a[1].repos.length || a[0].localeCompare(b[0]))
      .map(([name, e]) => ({
        name,
        label: name,
        description: `${plural(e.repos.length, 'repository', 'repositories')}${e.current ? `, current in ${e.current}` : ''}`,
      }));
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Checkout Branch',
      placeHolder: 'The branch is checked out in every repository that has it; the others stay as they are',
      matchOnDescription: true,
    });
    if (!pick) {
      return;
    }
    const targets = byBranch.get(pick.name)!.repos.filter(r => r.status.branch !== pick.name);
    await this.checkout(targets, ['checkout', pick.name], `Checkout ${pick.name}`);
  }

  async checkoutInRepo(repo: Repo): Promise<void> {
    const names = (await this.branchNames(repo)).filter(n => n !== repo.status.branch).sort();
    const pick = await vscode.window.showQuickPick(names, { title: `Checkout Branch in ${repo.name}`, placeHolder: `Current: ${repo.branchLabel}` });
    if (pick) {
      await this.checkout([repo], ['checkout', pick], `Checkout ${pick}`);
    }
  }

  async newBranch(): Promise<void> {
    const name = (
      await vscode.window.showInputBox({
        title: 'New Branch',
        prompt: 'Branch name',
        validateInput: v => (/^[^\s~^:?*\[\\]+$/.test(v.trim()) && !v.trim().startsWith('-') ? undefined : 'Not a valid branch name'),
      })
    )?.trim();
    if (!name) {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      this.manager.repos.map(repo => ({
        repo,
        label: repo.name,
        description: repo.branchLabel + (repo.status.changes.length ? `  •  ${repo.status.changes.length} changed` : ''),
        picked: repo.status.changes.length > 0,
      })),
      { canPickMany: true, title: `Create Branch "${name}"`, placeHolder: 'Repositories to create the branch in (those with changes are preselected)', matchOnDescription: true },
    );
    if (picked?.length) {
      await this.checkout(picked.map(p => p.repo), ['checkout', '-b', name], `New branch ${name}`);
    }
  }

  /** Local branch names plus the names of remote branches, without the remote's name. */
  private async branchNames(repo: Repo): Promise<string[]> {
    const r = await git(repo.root, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    const names = new Set<string>();
    for (const ref of r.stdout.split('\n').map(s => s.trim()).filter(Boolean)) {
      if (ref.startsWith('refs/heads/')) {
        names.add(ref.slice('refs/heads/'.length));
      } else {
        const name = ref.slice('refs/remotes/'.length).split('/').slice(1).join('/');
        if (name && name !== 'HEAD') {
          names.add(name);
        }
      }
    }
    return [...names];
  }

  private async checkout(repos: Repo[], args: string[], title: string): Promise<void> {
    if (!repos.length) {
      void vscode.window.showInformationMessage('Every repository that has this branch is already on it.');
      return;
    }
    this.header(title);
    const results = await pool(repos, this.concurrency, async repo => ({ repo, ok: (await this.run(repo, args)).code === 0 }));
    await Promise.all(repos.map(r => this.manager.refresh(r)));
    const failed = results.filter(r => !r.ok);
    void this.report(
      failed.length
        ? `${title}: failed in ${failed.map(f => f.repo.name).join(', ')}.`
        : `${title}: done in ${plural(repos.length, 'repository', 'repositories')}.`,
      failed.length > 0,
    );
  }

  openTerminal(repo: Repo): void {
    vscode.window.createTerminal({ name: repo.name, cwd: repo.root }).show();
  }
}
