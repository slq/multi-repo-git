// Runs inside a real VS Code extension host (started by runSmoke.ts) against a throw-away workspace.
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Node } from '../changesView';
import type { Api } from '../extension';
import { git } from '../git';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) {
      return;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

async function test(log: (line: string) => void): Promise<void> {
  const ext = vscode.extensions.getExtension<Api>('local.multirepo-git');
  assert.ok(ext, 'extension not found');
  const api = await ext.activate();
  await api.ready;
  const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const repo = (name: string) => {
    const r = api.manager.repos.find(x => x.name === name);
    assert.ok(r, `repository ${name} not found`);
    return r;
  };

  assert.deepStrictEqual(api.manager.repos.map(r => r.name), ['group/service-b', 'service-a', path.basename(ws)].sort((a, b) => a.localeCompare(b)));
  log('discovered 3 repositories, one of them the workspace root');

  // The root repository must not list the nested repositories as its own unversioned files.
  assert.deepStrictEqual(repo(path.basename(ws)).status.changes.map(c => c.path), ['root.txt']);

  const walk = (node?: Node): string[] =>
    api.changes.getChildren(node).flatMap(n => {
      const item = api.changes.getTreeItem(n);
      const checked = item.checkboxState === vscode.TreeItemCheckboxState.Checked ? 'x' : ' ';
      return [`[${checked}] ${n.type} ${typeof item.label === 'string' ? item.label : (item.label?.label ?? '')}`, ...walk(n).map(l => '  ' + l)];
    });
  const tree = walk();
  log('tree:\n' + tree.map(l => '    ' + l).join('\n'));
  assert.ok(tree.includes('[x] group Changes') && tree.includes('[ ] group Unversioned Files'));
  assert.ok(tree.some(l => l.trim() === '[x] dir src/main/java'), 'single-child folders are shown as one row');

  const contributed: string[] = ext.packageJSON.contributes.commands.map((c: { command: string }) => c.command);
  const registered = new Set(await vscode.commands.getCommands(true));
  assert.deepStrictEqual(contributed.filter(c => !registered.has(c)), []);
  await vscode.commands.executeCommand('multirepoGit.changes.focus');
  await vscode.commands.executeCommand('multirepoGit.viewAsList');
  assert.ok(!walk().some(l => l.includes(' dir ')));
  await vscode.commands.executeCommand('multirepoGit.viewAsTree');
  log(`all ${contributed.length} commands registered, views open`);

  // File watcher: a new change shows up without a manual refresh.
  const a = repo('service-a');
  fs.writeFileSync(path.join(a.root, 'watched.txt'), 'new\n');
  await until('the watcher to report watched.txt', () => a.status.changes.some(c => c.path === 'watched.txt'));
  log('file watcher picked up a new file');

  // Update Project with a dirty working tree: service-a is one commit behind its upstream.
  const head = async (root: string) => (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const before = await head(a.root);
  await api.commands.updateProject();
  assert.notStrictEqual(await head(a.root), before, 'service-a should have moved to the upstream commit');
  assert.ok(fs.existsSync(path.join(a.root, 'incoming.txt')));
  assert.strictEqual(fs.readFileSync(path.join(a.root, 'src/main/java/App.java'), 'utf8'), 'class App { int changed; }\n', 'local change survives the update');
  assert.deepStrictEqual([a.status.ahead, a.status.behind], [0, 0]);
  log('Update Project pulled service-a and kept its local changes');

  // Commit: the ticked files of every repository in one go; unticked ones stay.
  const b = repo('group/service-b');
  api.changes.setChecked(
    api.changes.filesUnder({ type: 'repo', repo: a }).filter(f => f.change.path === 'watched.txt'),
    true,
  );
  api.changes.setChecked(
    api.changes.filesUnder({ type: 'repo', repo: b }).filter(f => f.change.path === 'skip.txt'),
    false,
  );
  await api.commitView.setMessage('smoke commit');
  await api.commands.commit(false);
  const subject = async (root: string) => (await git(root, ['log', '-1', '--format=%s'])).stdout.trim();
  assert.strictEqual(await subject(a.root), 'smoke commit');
  assert.strictEqual(await subject(b.root), 'smoke commit');
  assert.strictEqual(await subject(ws), 'smoke commit');
  await until('statuses after commit', () => a.status.ahead === 1);
  assert.deepStrictEqual(a.status.changes.map(c => c.path), ['notes.txt']);
  assert.deepStrictEqual(b.status.changes.map(c => c.path), ['skip.txt']);
  assert.strictEqual(api.commitView.message, '');
  log('one commit landed in 3 repositories; unticked files were left alone');

  // Changelists: new changes join the active list, and only the active list is ticked by default.
  const listOf = (rel: string) => api.changes.groupsOf(b, b.status.changes.find(c => c.path === rel)!).map(g => api.changelists.get(g)!.name).join('+');
  assert.strictEqual(listOf('skip.txt'), 'Changes');
  const feature = api.changelists.create('Feature-ABC', true);
  fs.writeFileSync(path.join(b.root, 'build.gradle'), '// v3\n');
  fs.writeFileSync(path.join(b.root, 'fresh.txt'), 'unversioned\n');
  await until('the new changes to show up', () => ['build.gradle', 'fresh.txt'].every(p => b.status.changes.some(c => c.path === p)));
  await sleep(300);
  assert.strictEqual(listOf('build.gradle'), 'Feature-ABC');
  assert.strictEqual(listOf('skip.txt'), 'Changes', 'a file stays in its list when the active list changes');
  const fresh = api.changes.filesUnder({ type: 'repo', repo: b }).filter(f => f.change.path === 'fresh.txt');
  await api.commands.moveFiles(fresh, feature.id);
  await until('fresh.txt to be added', () => b.status.changes.some(c => c.path === 'fresh.txt' && c.kind === 'added'));
  await sleep(300);
  assert.strictEqual(listOf('fresh.txt'), 'Feature-ABC');
  log('changelists:\n' + walk().map(l => '    ' + l).join('\n'));
  assert.deepStrictEqual([...api.changes.included().values()].flat().map(s => s.change.path).sort(), ['build.gradle', 'fresh.txt']);
  await api.commitView.setMessage('feature commit');
  await api.commands.commit(false);
  assert.strictEqual(await subject(b.root), 'feature commit');
  await until('status after the feature commit', () => b.status.changes.length === 1);
  assert.deepStrictEqual(b.status.changes.map(c => c.path), ['skip.txt']);
  api.changelists.remove(feature.id);
  assert.strictEqual(api.changelists.activeId, 'default');
  log('new changes joined the active changelist; committing took only that list');

  // One file with changes in two changelists: a change made while List-A is active stays there,
  // a later change elsewhere in the file made while List-B is active goes to List-B.
  const text = (changed: number[]) => Array.from({ length: 30 }, (_, i) => `line ${i + 1}${changed.includes(i + 1) ? ' changed' : ''}`).join('\n') + '\n';
  const multi = path.join(b.root, 'multi.txt');
  fs.writeFileSync(multi, text([]));
  await git(b.root, ['add', 'multi.txt']);
  assert.strictEqual((await git(b.root, ['commit', '-q', '-m', 'multi', '--', 'multi.txt'])).code, 0);
  const hunks = () => b.diffs.get('multi.txt')?.hunks.length ?? 0;
  const listA = api.changelists.create('List-A', true);
  fs.writeFileSync(multi, text([3]));
  await until('the first change', () => hunks() === 1);
  await sleep(300);
  const listB = api.changelists.create('List-B', true);
  fs.writeFileSync(multi, text([3, 20]));
  await until('the second change', () => hunks() === 2);
  await sleep(300);
  assert.strictEqual(listOf('multi.txt'), 'List-A+List-B');
  fs.writeFileSync(multi, text([3, 4, 20])); // growing List-A's block while List-B is active keeps it in List-A
  await until('the grown block', () => b.diffs.get('multi.txt')?.hunks[0]?.oldLines === 2);
  await sleep(300);
  assert.strictEqual(listOf('multi.txt'), 'List-A+List-B');
  log('one file, two changelists:\n' + walk().map(l => '    ' + l).join('\n'));
  const multiChange = () => b.status.changes.find(c => c.path === 'multi.txt')!;
  const leftSide = await vscode.workspace.openTextDocument(
    vscode.Uri.from({ scheme: 'multirepo-git', path: '/multi.txt', query: JSON.stringify({ repo: b.root, ref: 'HEAD', path: 'multi.txt', list: listB.id }) }),
  );
  assert.strictEqual(leftSide.getText(), text([3, 4]), "the diff of List-B's part compares against HEAD plus List-A's changes");
  assert.deepStrictEqual([...api.changes.included().values()].flat().map(s => [s.change.path, s.lists]), [['multi.txt', [listB.id]]]);
  await api.commitView.setMessage('only List-B');
  await api.commands.commit(false);
  assert.strictEqual(await subject(b.root), 'only List-B');
  assert.strictEqual((await git(b.root, ['show', 'HEAD:multi.txt'])).stdout, text([20]));
  assert.strictEqual(fs.readFileSync(multi, 'utf8'), text([3, 4, 20]));
  await until('the rest of the file to remain in List-A', () => hunks() === 1 && multiChange().x === '.');
  await sleep(300);
  assert.strictEqual(listOf('multi.txt'), 'List-A', "the uncommitted block is recognised after HEAD moved");
  api.changelists.moveHunks(`${b.root}\0multi.txt`, [0], listB.id);
  assert.strictEqual(listOf('multi.txt'), 'List-B');
  await api.commitView.setMessage('the rest');
  await api.commands.commit(false);
  assert.strictEqual((await git(b.root, ['show', 'HEAD:multi.txt'])).stdout, text([3, 4, 20]));
  api.changelists.remove(listA.id);
  api.changelists.remove(listB.id);
  log("committed List-B's lines of the file alone; List-A's lines stayed uncommitted in List-A");

  // Push.
  await api.commands.pushRepo(a);
  assert.strictEqual(a.status.ahead, 0);
  const remoteHead = (await git(a.root, ['rev-parse', 'origin/main'])).stdout.trim();
  assert.strictEqual(remoteHead, await head(a.root));
  log('push delivered the commit to the remote');
}

export async function run(): Promise<void> {
  const lines: string[] = [];
  let failure: unknown;
  try {
    await test(l => lines.push(l));
    lines.push('SMOKE TEST PASSED');
  } catch (e) {
    failure = e;
    lines.push('SMOKE TEST FAILED', e instanceof Error ? (e.stack ?? e.message) : String(e));
  }
  if (process.env.MULTIREPO_SMOKE_RESULT) {
    fs.writeFileSync(process.env.MULTIREPO_SMOKE_RESULT, lines.join('\n') + '\n');
  }
  if (failure) {
    throw failure;
  }
}
