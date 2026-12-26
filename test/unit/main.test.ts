import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { removeContainersBeforeExit } from '../../src/daemon/container.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { start } from '../../src/daemon/main.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, issue } from '../support/fixtures.ts';

const LLM_KEY = 'sk-test-0123456789';
const env = { BACKLOG_API_KEY: FakeBacklog.API_KEY, LLM_API_KEY: LLM_KEY };
const mainPath = fileURLToPath(new URL('../../src/daemon/main.ts', import.meta.url));
const requester = { id: 20, name: '依頼者' };
const originalPath = process.env.PATH;
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

let root: string;
let binDir: string;
let dataDir: string;
let configPath: string;
let backlog: FakeBacklog;
let listeners: Record<string, Function[]>;

const fakeDocker = () => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const work = ${JSON.stringify(join(dataDir, 'work'))};
const entries = fs.existsSync(work) ? fs.readdirSync(work) : [];
fs.appendFileSync(__dirname + '/calls', JSON.stringify({ args, work: entries }) + '\\n');
if (args[0] === 'ps') {
  if (fs.existsSync(__dirname + '/slow-ps')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  process.stdout.write('leftover-id\\n');
}
if (args[0] === 'start') {
  fs.writeFileSync(__dirname + '/pid', String(process.pid));
  setInterval(() => {}, 1000);
}
if (args[0] === 'rm' && fs.existsSync(__dirname + '/pid')) {
  process.kill(Number(fs.readFileSync(__dirname + '/pid', 'utf8')), 'SIGKILL');
  fs.rmSync(__dirname + '/pid');
}
`;

async function command(name: string, script: string): Promise<void> {
  await writeFile(join(binDir, name), script);
  await chmod(join(binDir, name), 0o755);
}

async function dockerCalls(): Promise<{ args: string[]; work: string[] }[]> {
  const calls = await readFile(join(binDir, 'calls'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return calls.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const dockerSubcommands = async () => (await dockerCalls()).map((call) => call.args[0]);
const exists = (path: string) => access(path).then(() => true, () => false);
const run = () => start({ configPath, env, backlogBaseUrl: backlog.url });

function killIfRunning(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function killFakeContainer(): Promise<void> {
  if (!(await exists(join(binDir, 'pid')))) return;
  killIfRunning(Number(await readFile(join(binDir, 'pid'), 'utf8')));
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, '待っても条件を満たしません');
    await sleep(20);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'main-'));
  binDir = join(root, 'bin');
  dataDir = join(root, 'data');
  configPath = join(root, 'config.yaml');
  await mkdir(binDir);
  await writeFile(configPath, `
backlog:
  host: example.backlog.jp
dataDir: ${dataDir}
pollSeconds: 60
limits:
  workMinutes: 60
  verifyMinutes: 15
  usd: 5
projects:
  PROJ:
    repository: website
    baseBranch: main
    targetBranch: main
    image: proj-agent:latest
    verify: none
`);
  await command('docker', fakeDocker());
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  backlog = await FakeBacklog.start();
  backlog.users = [AI, requester];
  listeners = Object.fromEntries(signals.map((signal) => [signal, process.listeners(signal)]));
});

afterEach(async () => {
  mock.restoreAll();
  process.env.PATH = originalPath;
  for (const signal of signals) {
    for (const listener of process.listeners(signal)) {
      if (!listeners[signal]?.includes(listener)) process.off(signal, listener);
    }
  }
  await backlog.close();
  await removeTree(root);
});

async function assertNothingStarted(): Promise<void> {
  assert.deepEqual(backlog.requests, []);
  assert.deepEqual((await dockerSubcommands()).filter((each) => each !== 'version'), []);
}

test('root では、何も確かめる前に起動をやめる', async () => {
  mock.method(process as Required<NodeJS.Process>, 'getuid', () => 0);
  await assert.rejects(start({ configPath: join(root, 'none.yaml'), env: {} }), /root/);
  await assertNothingStarted();
});

test('設定に誤りがあれば、起動しない', async () => {
  await writeFile(configPath, 'pollSeconds: 60\n');
  await assert.rejects(run(), /設定に誤りがあります/);
  await assertNothingStarted();
});

for (const name of ['BACKLOG_API_KEY', 'LLM_API_KEY'] as const) {
  for (const [state, value] of [['ない', undefined], ['空の', ''], ['空白だけの', ' \t\n']] as const) {
    test(`${name} が${state}ときは、名前を示して起動しない`, async () => {
      await assert.rejects(
        start({ configPath, env: { ...env, [name]: value }, backlogBaseUrl: backlog.url }),
        (error: Error) => error.message.includes(name) && !error.message.includes(LLM_KEY),
      );
      await assertNothingStarted();
    });
  }
  for (const [position, value] of [['前', ` ${LLM_KEY}`], ['後ろ', `${LLM_KEY}\n`]] as const) {
    test(`${name} の${position}に空白があれば、値を出さずに、名前と理由を示して起動しない`, async () => {
      await assert.rejects(
        start({ configPath, env: { ...env, [name]: value }, backlogBaseUrl: backlog.url }),
        (error: Error) => error.message.includes(name) && /前後に空白や改行があります/.test(error.message) && !error.message.includes(LLM_KEY),
      );
      await assertNothingStarted();
    });
  }
}

test('Git が使えなければ、起動しない', async () => {
  await command('git', '#!/bin/sh\necho broken >&2\nexit 1\n');
  await assert.rejects(run(), /git --version に失敗しました: broken/);
  await assertNothingStarted();
});

test('Docker が使えなければ、起動しない', async () => {
  await command('docker', '#!/bin/sh\necho Cannot connect to the Docker daemon >&2\nexit 1\n');
  await assert.rejects(run(), /docker version に失敗しました: Cannot connect/);
  assert.deepEqual(backlog.requests, []);
});

test('Backlog から取得できなければ、片付けずに起動をやめる', async () => {
  await mkdir(join(dataDir, 'work', 'old'), { recursive: true });
  backlog.failNext(401);
  await assert.rejects(run(), /401/);
  assert.deepEqual(await dockerSubcommands(), ['version']);
  assert.deepEqual(await readdir(join(dataDir, 'work')), ['old']);
});

test('担当者を外せなければ、片付けを済ませたうえで、繰り返さずに止まる', async () => {
  await mkdir(join(dataDir, 'work', 'old', 'locked'), { recursive: true });
  await chmod(join(dataDir, 'work', 'old', 'locked'), 0o000);
  await mkdir(join(dataDir, 'logs'));
  await writeFile(join(dataDir, 'logs', 'old.log'), '');
  backlog.issues = [issue({ createdUser: AI })];
  backlog.ignoreAssigneeChange = true;
  const printed = mock.method(console, 'error', () => {});

  await assert.rejects(run(), /担当者が指定のとおりに変わっていません/);

  for (const call of printed.mock.calls) assert.match(String(call.arguments[0]), /^\d{4}-\d\d-\d\dT/);
  assert.equal(backlog.updates.length, 1);
  assert.equal(backlog.updates[0]?.assigneeId, '');
  assert.deepEqual(await dockerCalls(), [
    { args: ['version'], work: ['old'] },
    { args: ['ps', '--all', '--quiet', '--filter', `label=backlog-agent-runner=${AI.id}`], work: ['old'] },
    { args: ['rm', '--force', 'leftover-id'], work: ['old'] },
  ]);
  assert.deepEqual(await readdir(join(dataDir, 'work')), []);
  assert.deepEqual(await readdir(join(dataDir, 'logs')), ['old.log']);
});

function spawnDaemon() {
  const script = `import { start } from ${JSON.stringify(mainPath)};
    await start({ ...JSON.parse(process.argv[1]), env: process.env });`;
  const daemon = spawn(process.execPath, [
    '--input-type=module', '--eval', script, JSON.stringify({ configPath, backlogBaseUrl: backlog.url }),
  ], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const closed = once(daemon, 'close');
  const output = Promise.all([text(daemon.stdout), text(daemon.stderr)]).then((texts) => texts.join(''));
  return { daemon, closed, output };
}

async function startWorkingDaemon() {
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const git = (...args: string[]) => execFileSync('git', args, {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '--quiet', '--initial-branch=main', seed);
  git('-C', seed, '-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'first');
  git('clone', '--quiet', '--bare', seed, remote);
  backlog.sshUrl = remote;
  backlog.issues = [issue({ createdUser: requester })];

  const { daemon, closed, output } = spawnDaemon();
  const stop = async () => {
    daemon.kill('SIGKILL');
    await killFakeContainer();
  };
  await until(() => exists(join(binDir, 'pid'))).catch(async (error) => {
    await stop();
    throw error;
  });
  return { daemon, closed, output, stop };
}

const removalCalls = [
  ['ps', '--all', '--quiet', '--filter', `label=backlog-agent-runner=${AI.id}`],
  ['rm', '--force', 'leftover-id'],
];
const callsAfter = async (count: number) => (await dockerCalls()).slice(count).map((call) => call.args);

for (const signal of signals) {
  test(`作業中に ${signal} を受けたら、コンテナを消し、課題を変えずに終わる`, async () => {
    const { daemon, closed, output, stop } = await startWorkingDaemon();
    try {
      const before = (await dockerCalls()).length;
      daemon.kill(signal);
      const [code, killedBy] = await closed;

      assert.deepEqual([code, killedBy], [0, null], await output);
      assert.match(await output, new RegExp(`\\d{4}-\\d\\d-\\d\\dT.*${signal}`));
      assert.deepEqual(await callsAfter(before), removalCalls);
      assert.deepEqual(backlog.updates, []);
    } finally {
      await stop();
    }
  });
}

test('片付けの途中で、プロセスグループにもう一度 SIGINT が届いても、コンテナを消してから終わる', async () => {
  const { daemon, closed, output, stop } = await startWorkingDaemon();
  try {
    await writeFile(join(binDir, 'slow-ps'), '');
    const before = (await dockerCalls()).length;
    process.kill(-daemon.pid!, 'SIGINT');
    await until(async () => (await callsAfter(before)).some(([name]) => name === 'ps'));
    process.kill(-daemon.pid!, 'SIGINT');
    const [code, killedBy] = await closed;

    assert.deepEqual([code, killedBy], [0, null], await output);
    assert.deepEqual(await callsAfter(before), removalCalls);
  } finally {
    await stop();
  }
});

test('Git が動いているあいだに合図を受けたら、コンテナを消す前に、Git をグループごと止める', async () => {
  const pidFile = join(binDir, 'ssh.pid');
  const seenFile = join(binDir, 'seen');
  await command('ssh', `#!/bin/sh\necho $$ > '${pidFile}.tmp'\nmv '${pidFile}.tmp' '${pidFile}'\nexec sleep 60\n`);
  await command('docker', `#!/bin/sh
[ "$1" = ps ] && [ -f '${pidFile}' ] || exit 0
tries=0
while kill -0 "$(cat '${pidFile}')" 2>/dev/null; do
  tries=$((tries + 1))
  [ $tries -lt 20 ] || { echo alive > '${seenFile}'; exit 0; }
  sleep 0.1
done
echo stopped > '${seenFile}'
`);
  backlog.sshUrl = 'ssh://git@example.backlog.jp/PROJ/website.git';
  backlog.issues = [issue({ createdUser: requester })];
  const { daemon, closed, output } = spawnDaemon();
  try {
    await until(() => exists(pidFile));
    daemon.kill('SIGTERM');
    const [code, killedBy] = await closed;

    assert.deepEqual([code, killedBy], [0, null], await output);
    assert.equal(await readFile(seenFile, 'utf8'), 'stopped\n');
    assert.deepEqual(backlog.updates, []);
  } finally {
    daemon.kill('SIGKILL');
    if (await exists(pidFile)) killIfRunning(Number(await readFile(pidFile, 'utf8')));
  }
});

test('終了前の片付けは、Docker が応答しなければ時間の上限で失敗にする', async () => {
  await command('docker', '#!/bin/sh\nexec /bin/sleep 5\n');
  const startedAt = Date.now();
  assert.throws(() => removeContainersBeforeExit('label', 500), /ETIMEDOUT/);
  assert.ok(Date.now() - startedAt < 4000);
});

test('終了前の片付けで、コンテナを消せなければ失敗にする', async () => {
  await command('docker', '#!/bin/sh\n[ "$1" != ps ] || { echo first; echo second; exit 0; }\necho permission denied >&2\nexit 1\n');
  assert.throws(() => removeContainersBeforeExit('label'), /docker rm --force first second[\s\S]*permission denied/);
});

test('終了前の片付けで、コンテナがすでに消えている途中なら失敗にしない', async () => {
  await command('docker', '#!/bin/sh\n[ "$1" != ps ] || { echo first; exit 0; }\necho "Error response from daemon: removal of container first is already in progress" >&2\nexit 1\n');
  removeContainersBeforeExit('label');
});

test('終了前の片付けで、消えている途中のコンテナのほかに消せないものがあれば失敗にする', async () => {
  await command('docker', '#!/bin/sh\n[ "$1" != ps ] || { echo first; echo second; exit 0; }\necho "Error response from daemon: removal of container first is already in progress" >&2\necho permission denied >&2\nexit 1\n');
  assert.throws(() => removeContainersBeforeExit('label'), /permission denied/);
});

test('起動時の片付けは、work がリンクでも、リンクを残して中身だけを消す', async () => {
  const elsewhere = join(root, 'elsewhere');
  await mkdir(join(elsewhere, 'old'), { recursive: true });
  await mkdir(dataDir);
  await symlink(elsewhere, join(dataDir, 'work'));
  backlog.issues = [issue({ createdUser: AI })];
  backlog.ignoreAssigneeChange = true;
  mock.method(console, 'error', () => {});
  await assert.rejects(run(), /担当者が指定のとおりに変わっていません/);
  assert.deepEqual(await readdir(elsewhere), []);
  assert.ok((await lstat(join(dataDir, 'work'))).isSymbolicLink());
});

for (const [name, args, environment, expected] of [
  ['設定ファイルを指定しなければ', [], env, /使い方/],
  ['API キーがなければ', ['config'], { BACKLOG_API_KEY: 'x' }, /LLM_API_KEY/],
] as const) {
  test(`直接起動して${name}、理由を標準エラーに出して終了コード1で終わる`, async () => {
    const daemon = spawn(process.execPath, [mainPath, ...args.map(() => configPath)], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...environment }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const [stderr, [code]] = await Promise.all([text(daemon.stderr), once(daemon, 'close')]);
    assert.equal(code, 1);
    assert.match(stderr, expected);
    assert.match(stderr, /^\d{4}-\d\d-\d\dT/);
  });
}
