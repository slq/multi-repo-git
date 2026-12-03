// Builds a throw-away multi-repository workspace and runs smoke.ts in the installed VS Code,
// with its own profile so the running editor is not touched. Run with: npm run test:smoke
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { git } from '../git';

function findCode(): string {
  if (process.env.VSCODE_EXE) {
    return process.env.VSCODE_EXE;
  }
  if (process.platform !== 'win32') {
    return 'code';
  }
  const cmd = execFileSync('where', ['code.cmd'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  return path.join(path.dirname(path.dirname(cmd)), 'Code.exe');
}

async function must(cwd: string, ...args: string[]): Promise<void> {
  const r = await git(cwd, args);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
  }
}

const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

async function newRepo(root: string, name: string): Promise<void> {
  fs.mkdirSync(root, { recursive: true });
  await must(root, 'init', '-q', '-b', 'main');
  await must(root, 'config', 'user.name', name);
  await must(root, 'config', 'user.email', 'test@example.invalid');
  await must(root, 'config', 'commit.gpgsign', 'false');
  await must(root, 'config', 'core.autocrlf', 'false');
}

async function main(): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'multirepo-smoke-'));
  const ws = path.join(base, 'workspace');
  const a = path.join(ws, 'service-a');
  const b = path.join(ws, 'group', 'service-b');

  await newRepo(ws, 'Root');
  write(ws, 'root.txt', 'one\n');
  await must(ws, 'add', '-A');
  await must(ws, 'commit', '-q', '-m', 'initial');
  write(ws, 'root.txt', 'two\n');

  await newRepo(a, 'A');
  write(a, 'src/main/java/App.java', 'class App {}\n');
  await must(a, 'add', '-A');
  await must(a, 'commit', '-q', '-m', 'initial');
  const remote = path.join(base, 'service-a.git');
  await must(base, 'init', '-q', '--bare', '-b', 'main', remote);
  await must(a, 'remote', 'add', 'origin', remote);
  await must(a, 'push', '-q', '-u', 'origin', 'main');
  const other = path.join(base, 'other-clone');
  await must(base, 'clone', '-q', remote, other);
  await must(other, 'config', 'user.name', 'Other');
  await must(other, 'config', 'user.email', 'other@example.invalid');
  write(other, 'incoming.txt', 'from a colleague\n');
  await must(other, 'add', '-A');
  await must(other, 'commit', '-q', '-m', 'incoming');
  await must(other, 'push', '-q');
  write(a, 'src/main/java/App.java', 'class App { int changed; }\n');
  write(a, 'notes.txt', 'unversioned\n');

  await newRepo(b, 'B');
  write(b, 'build.gradle', '// v1\n');
  write(b, 'skip.txt', 'v1\n');
  await must(b, 'add', '-A');
  await must(b, 'commit', '-q', '-m', 'initial');
  write(b, 'build.gradle', '// v2\n');
  write(b, 'skip.txt', 'v2\n');

  const result = path.join(base, 'result.txt');
  const env: NodeJS.ProcessEnv = { ...process.env, MULTIREPO_SMOKE_RESULT: result };
  delete env.ELECTRON_RUN_AS_NODE;
  const project = path.resolve(__dirname, '..', '..');
  const child = spawn(
    findCode(),
    [
      ws,
      `--extensionDevelopmentPath=${project}`,
      `--extensionTestsPath=${path.join(project, 'out', 'test', 'smoke.js')}`,
      `--user-data-dir=${path.join(base, 'user-data')}`,
      `--extensions-dir=${path.join(base, 'extensions')}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
    ],
    { env, stdio: 'ignore' },
  );
  const timer = setTimeout(() => child.kill(), 180_000);
  const code = await new Promise<number>(resolve => child.on('exit', c => resolve(c ?? -1)));
  clearTimeout(timer);
  console.log(fs.existsSync(result) ? fs.readFileSync(result, 'utf8') : `No result file; VS Code exited with ${code}`);
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    console.log(`Could not remove ${base}`);
  }
  process.exit(code === 0 && fs.existsSync(result) === false ? 1 : code);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
