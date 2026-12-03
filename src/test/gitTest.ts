// Tests of the Git layer against throw-away repositories. Run with: npm run test:git
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyHunks, Change, commitChanges, commitWithHunks, discoverRepos, getDiffs, getStatus, git, parseStatus, resolveGitDir, rollbackChanges } from '../git';

const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

async function must(root: string, ...args: string[]): Promise<string> {
  const r = await git(root, args);
  assert.strictEqual(r.code, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

async function newRepo(root: string): Promise<void> {
  fs.mkdirSync(root, { recursive: true });
  await must(root, 'init', '-q', '-b', 'main');
  await must(root, 'config', 'user.name', 'Test');
  await must(root, 'config', 'user.email', 'test@example.invalid');
  await must(root, 'config', 'commit.gpgsign', 'false');
}

const status = async (root: string) => getStatus(root, await resolveGitDir(root));
const find = (changes: Change[], p: string) => {
  const c = changes.find(x => x.path === p);
  assert.ok(c, `no change for ${p} in ${JSON.stringify(changes)}`);
  return c;
};

async function main(): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'multirepo-git-'));
  try {
    // --- parsing
    const parsed = parseStatus(
      ['# branch.oid abc', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -3',
       '1 .M N... 100644 100644 100644 h1 h2 dir with space/a b.txt',
       '2 R. N... 100644 100644 100644 h1 h2 R100 new name.txt', 'old name.txt',
       'u UU N... 100644 100644 100644 100644 h1 h2 h3 conflicted.txt',
       '? new.txt', ''].join('\0'),
    );
    assert.deepStrictEqual([parsed.branch, parsed.upstream, parsed.ahead, parsed.behind], ['main', 'origin/main', 2, 3]);
    assert.deepStrictEqual(
      parsed.changes.map(c => [c.path, c.kind, c.origPath]),
      [['dir with space/a b.txt', 'modified', undefined], ['new name.txt', 'renamed', 'old name.txt'], ['conflicted.txt', 'conflict', undefined], ['new.txt', 'untracked', undefined]],
    );

    // --- discovery: root repository, nested ones, ignored folders
    const ws = path.join(base, 'ws');
    await newRepo(ws);
    await newRepo(path.join(ws, 'service-a'));
    await newRepo(path.join(ws, 'group', 'service-b'));
    await newRepo(path.join(ws, 'node_modules', 'dep'));
    const found = await discoverRepos(ws, 4, new Set(['node_modules']));
    assert.deepStrictEqual(found.map(f => path.relative(ws, f).split(path.sep).join('/')).sort(), ['', 'group/service-b', 'service-a']);
    assert.deepStrictEqual((await discoverRepos(ws, 1, new Set(['node_modules']))).length, 2);

    // --- commit only the selected files
    const a = path.join(ws, 'service-a');
    write(a, 'keep.txt', 'one\n');
    write(a, 'gone.txt', 'bye\n');
    write(a, 'staged-gone.txt', 'bye\n');
    write(a, 'old.txt', 'rename me\nwith enough text to be detected as a rename\n');
    write(a, 'src/[odd] name.txt', 'x\n');
    await must(a, 'add', '-A');
    await must(a, 'commit', '-q', '-m', 'initial');

    write(a, 'keep.txt', 'two\n');
    write(a, 'src/[odd] name.txt', 'y\n');
    write(a, 'src/new file.txt', 'new\n');
    write(a, 'not-selected.txt', 'stays unversioned\n');
    fs.rmSync(path.join(a, 'gone.txt'));
    await must(a, 'rm', '-q', 'staged-gone.txt');
    await must(a, 'mv', 'old.txt', 'renamed.txt');
    write(a, 'staged-other.txt', 'staged but not selected\n');
    await must(a, 'add', 'staged-other.txt');

    let st = await status(a);
    assert.strictEqual(st.branch, 'main');
    assert.strictEqual(find(st.changes, 'keep.txt').kind, 'modified');
    assert.strictEqual(find(st.changes, 'gone.txt').kind, 'deleted');
    assert.strictEqual(find(st.changes, 'staged-gone.txt').kind, 'deleted');
    assert.strictEqual(find(st.changes, 'renamed.txt').kind, 'renamed');
    assert.strictEqual(find(st.changes, 'renamed.txt').origPath, 'old.txt');
    assert.strictEqual(find(st.changes, 'src/new file.txt').kind, 'untracked');
    assert.strictEqual(find(st.changes, 'staged-other.txt').kind, 'added');

    const selected = ['keep.txt', 'gone.txt', 'staged-gone.txt', 'renamed.txt', 'src/[odd] name.txt', 'src/new file.txt'].map(p => find(st.changes, p));
    const commit = await commitChanges(a, 'second\n\nwith a body', selected, st.merging);
    assert.strictEqual(commit.code, 0, commit.stderr + commit.stdout);
    const committed = (await must(a, 'show', '--name-status', '--format=', '-M', 'HEAD')).trim().split('\n').map(l => l.replace(/\t/g, ' ')).sort();
    assert.deepStrictEqual(committed, ['A src/new file.txt', 'D gone.txt', 'D staged-gone.txt', 'M keep.txt', 'M src/[odd] name.txt', 'R100 old.txt renamed.txt'].sort());
    assert.strictEqual((await must(a, 'log', '-1', '--format=%B')).trim(), 'second\n\nwith a body');
    st = await status(a);
    assert.deepStrictEqual(st.changes.map(c => [c.path, c.kind]).sort(), [['not-selected.txt', 'untracked'], ['staged-other.txt', 'added']]);

    // --- rollback: modified, deleted, staged rename, added, unversioned
    write(a, 'keep.txt', 'three\n');
    fs.rmSync(path.join(a, 'renamed.txt'));
    await must(a, 'mv', 'src/new file.txt', 'src/moved.txt');
    st = await status(a);
    const rb = await rollbackChanges(a, st.changes);
    assert.strictEqual(rb.code, 0, rb.stderr);
    assert.deepStrictEqual(rb.toDelete.sort(), ['not-selected.txt', 'src/moved.txt']);
    for (const rel of rb.toDelete) {
      fs.rmSync(path.join(a, rel));
    }
    st = await status(a);
    // The added file is unversioned again and still on disk; everything else is back at HEAD.
    assert.deepStrictEqual(st.changes.map(c => [c.path, c.kind]), [['staged-other.txt', 'untracked']]);
    assert.strictEqual(fs.readFileSync(path.join(a, 'keep.txt'), 'utf8').trim(), 'two'); // line endings depend on core.autocrlf
    assert.ok(fs.existsSync(path.join(a, 'renamed.txt')) && fs.existsSync(path.join(a, 'src/new file.txt')));

    // --- ahead / behind against an upstream, and concluding a merge
    const remote = path.join(base, 'remote.git');
    await must(base, 'init', '-q', '--bare', '-b', 'main', remote);
    await must(a, 'remote', 'add', 'origin', remote);
    await must(a, 'push', '-q', '-u', 'origin', 'main');
    const clone = path.join(base, 'clone');
    await must(base, 'clone', '-q', remote, clone);
    await must(clone, 'config', 'user.name', 'Other');
    await must(clone, 'config', 'user.email', 'other@example.invalid');
    write(clone, 'keep.txt', 'theirs\n');
    await must(clone, 'commit', '-q', '-am', 'theirs');
    await must(clone, 'push', '-q');
    write(a, 'keep.txt', 'ours\n');
    await must(a, 'commit', '-q', '-am', 'ours');
    await must(a, 'fetch', '-q');
    st = await status(a);
    assert.deepStrictEqual([st.upstream, st.ahead, st.behind, st.upstreamGone], ['origin/main', 1, 1, false]);

    const pull = await git(a, ['pull', '--autostash', '--no-rebase', '--no-edit']);
    assert.notStrictEqual(pull.code, 0, 'the pull should stop on a conflict');
    st = await status(a);
    assert.strictEqual(st.merging, true);
    assert.strictEqual(find(st.changes, 'keep.txt').kind, 'conflict');
    write(a, 'keep.txt', 'resolved\n');
    const merge = await commitChanges(a, 'merge', [find(st.changes, 'keep.txt')], true);
    assert.strictEqual(merge.code, 0, merge.stderr + merge.stdout);
    st = await status(a);
    assert.deepStrictEqual([st.merging, st.ahead, st.behind], [false, 2, 0]);

    // --- commit single blocks of a file, a whole file next to them, and nothing else that is staged
    const original = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    write(a, 'dir with space/multi ü.txt', original.join('\n') + '\n');
    write(a, 'whole.txt', 'w1\n');
    await must(a, 'add', 'dir with space', 'whole.txt');
    await must(a, 'commit', '-q', '-m', 'multi');
    const withFirstAndLast = [...original];
    withFirstAndLast[1] = 'line 2 changed ü';
    withFirstAndLast.splice(27, 1); // line 28 deleted
    const edited = [...withFirstAndLast];
    edited.splice(15, 0, 'inserted A', 'inserted B');
    write(a, 'dir with space/multi ü.txt', edited.join('\n') + '\n');
    write(a, 'whole.txt', 'w2\n');
    write(a, 'staged-only.txt', 's\n');
    await must(a, 'add', 'staged-only.txt');
    let diff = (await getDiffs(a)).get('dir with space/multi ü.txt');
    assert.ok(diff, 'diff of the file with a space and a non-ASCII letter in its name');
    assert.deepStrictEqual(diff.hunks.map(h => [h.oldStart, h.oldLines, h.newLines]), [[2, 1, 1], [15, 0, 2], [28, 1, 0]]);
    st = await status(a);
    const partial = await commitWithHunks(a, await resolveGitDir(a), 'partial', [find(st.changes, 'whole.txt')], [{ diff, hunks: [diff.hunks[0], diff.hunks[2]] }]);
    assert.strictEqual(partial.code, 0, partial.stderr + partial.stdout);
    const lf = (s: string) => s.replace(/\r\n/g, '\n');
    assert.strictEqual(lf(await must(a, 'show', 'HEAD:dir with space/multi ü.txt')), withFirstAndLast.join('\n') + '\n');
    assert.strictEqual(lf(await must(a, 'show', 'HEAD:whole.txt')), 'w2\n');
    st = await status(a);
    assert.deepStrictEqual(
      st.changes.map(c => [c.path, c.kind, c.x + c.y]).sort(),
      [['dir with space/multi ü.txt', 'modified', '.M'], ['staged-only.txt', 'added', 'A.'], ['staged-other.txt', 'untracked', '??']],
    );
    diff = (await getDiffs(a)).get('dir with space/multi ü.txt');
    assert.deepStrictEqual(diff?.hunks.map(h => h.lines), [['+inserted A', '+inserted B']]);
    const head = (await git(a, ['show', 'HEAD:dir with space/multi ü.txt'], { binary: true })).stdout;
    assert.strictEqual(lf(Buffer.from(applyHunks(head, diff!.hunks), 'latin1').toString('utf8')), edited.join('\n') + '\n');

    console.log('git layer: all checks passed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
