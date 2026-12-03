import * as vscode from 'vscode';
import { ChangelistStore } from './changelists';
import { ChangeDecorations, ChangesProvider, FileNode, Node, RepositoriesProvider, RepoNode } from './changesView';
import { Commands, REVISION_SCHEME, RevisionContentProvider } from './commands';
import { CommitViewProvider } from './commitView';
import { setGitBinary } from './git';
import { RepoManager } from './model';

export interface Api {
  manager: RepoManager;
  changes: ChangesProvider;
  changelists: ChangelistStore;
  commands: Commands;
  commitView: CommitViewProvider;
  ready: Promise<void>;
}

export function activate(context: vscode.ExtensionContext): Api {
  const gitPath = vscode.workspace.getConfiguration('git').get<string | string[] | null>('path');
  setGitBinary(Array.isArray(gitPath) ? gitPath[0] : gitPath || undefined);

  const out = vscode.window.createOutputChannel('Git Projects');
  const manager = new RepoManager();
  const changelists = new ChangelistStore(context.workspaceState);
  const changes = new ChangesProvider(manager, changelists, context.workspaceState);
  const repositories = new RepositoriesProvider(manager);
  let commands: Commands;
  const commitView = new CommitViewProvider(context.workspaceState, push => void commands.commit(push));
  commands = new Commands(manager, changes, changelists, commitView, out);
  changes.onMove = (files, listId) => void commands.moveFiles(files, listId);

  const changesTree = vscode.window.createTreeView('multirepoGit.changes', {
    treeDataProvider: changes,
    dragAndDropController: changes,
    canSelectMany: true,
    manageCheckboxStateManually: true,
    showCollapseAll: true,
  });
  const reposTree = vscode.window.createTreeView('multirepoGit.repositories', { treeDataProvider: repositories });

  const setState = (state: 'scanning' | 'empty' | 'ready') => void vscode.commands.executeCommand('setContext', 'multirepoGit.state', state);
  setState('scanning');

  const updateSummary = () => {
    const selected = changes.included();
    const files = [...selected.values()].reduce((n, l) => n + l.length, 0);
    commitView.setSummary(
      files ? `${files} file${files === 1 ? '' : 's'} in ${selected.size} ${selected.size === 1 ? 'repository' : 'repositories'}` : 'No files ticked',
      files > 0,
    );
    const count = changes.changeCount();
    changesTree.badge = count ? { value: count, tooltip: `${count} changed file${count === 1 ? '' : 's'}` } : undefined;
    reposTree.description = `${manager.repos.length}`;
    if (manager.scanned) {
      setState(manager.repos.length ? 'ready' : 'empty');
    }
  };

  const repoOf = (arg: unknown) => (arg as RepoNode | undefined)?.repo;
  const register = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  context.subscriptions.push(
    out,
    manager,
    changesTree,
    reposTree,
    vscode.window.registerWebviewViewProvider('multirepoGit.commitView', commitView),
    vscode.window.registerFileDecorationProvider(new ChangeDecorations()),
    vscode.workspace.registerTextDocumentContentProvider(REVISION_SCHEME, new RevisionContentProvider(manager, changelists)),
    changesTree.onDidChangeCheckboxState(e => {
      for (const [node, state] of e.items) {
        changes.setChecked([node], state === vscode.TreeItemCheckboxState.Checked);
      }
    }),
    changes.onDidChangeSelection(updateSummary),
  );

  register('multirepoGit.updateProject', () => commands.updateProject());
  register('multirepoGit.pushAll', () => commands.pushAll());
  register('multirepoGit.fetchAll', () => commands.fetchAll());
  register('multirepoGit.commit', () => commands.commit(false));
  register('multirepoGit.commitAndPush', () => commands.commit(true));
  register('multirepoGit.checkoutBranch', () => commands.checkoutBranch());
  register('multirepoGit.newBranch', () => commands.newBranch());
  register('multirepoGit.refresh', () => manager.refreshAll());
  register('multirepoGit.rescan', () => manager.scan());
  register('multirepoGit.showOutput', () => out.show());
  register('multirepoGit.viewAsTree', () => changes.setMode('tree'));
  register('multirepoGit.viewAsList', () => changes.setMode('list'));
  register('multirepoGit.openChange', (node: FileNode) => commands.openChange(node));
  register('multirepoGit.openFile', (node: FileNode) => commands.openFile(node));
  register('multirepoGit.rollback', (node?: Node, selection?: Node[]) => commands.rollback(node, selection));
  register('multirepoGit.changelist.new', () => commands.newChangelist());
  register('multirepoGit.changelist.setActive', (node?: Node) => commands.setActiveChangelist(node));
  register('multirepoGit.changelist.rename', (node?: Node) => commands.renameChangelist(node));
  register('multirepoGit.changelist.delete', (node?: Node) => commands.deleteChangelist(node));
  register('multirepoGit.changelist.moveTo', (node?: Node, selection?: Node[]) => commands.moveToChangelist(node, selection));
  register('multirepoGit.changelist.moveLines', () => commands.moveLines());
  register('multirepoGit.repo.update', arg => repoOf(arg) && commands.updateProject([repoOf(arg)!]));
  register('multirepoGit.repo.push', arg => repoOf(arg) && commands.pushRepo(repoOf(arg)!));
  register('multirepoGit.repo.fetch', arg => repoOf(arg) && commands.fetchAll([repoOf(arg)!]));
  register('multirepoGit.repo.checkout', arg => repoOf(arg) && commands.checkoutInRepo(repoOf(arg)!));
  register('multirepoGit.repo.openTerminal', arg => repoOf(arg) && commands.openTerminal(repoOf(arg)!));

  const ready = manager.scan().then(updateSummary, e => {
    out.appendLine(`Scan failed: ${e instanceof Error ? e.stack : e}`);
    setState('empty');
  });
  return { manager, changes, changelists, commands, commitView, ready };
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
