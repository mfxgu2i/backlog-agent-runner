import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { removeContainersBeforeExit } from '../../src/daemon/container.ts';
import { baseImage } from '../../src/daemon/images.ts';
import { INTERRUPTED_COMMENT } from '../../src/daemon/messages.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { readCurrentIssue, writeCurrentIssue } from '../../src/daemon/state-files.ts';
import { start } from '../../src/daemon/main.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, issue, requester } from '../support/fixtures.ts';
import { createRemote } from '../support/git.ts';
import { until } from '../support/until.ts';

const LLM_KEY = 'sk-test-0123456789';
const env = {
  BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY: FakeBacklog.API_KEY, BACKLOG_AGENT_RUNNER_LLM_API_KEY: LLM_KEY,
};
const mainPath = fileURLToPath(new URL('../../src/daemon/main.ts', import.meta.url));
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
if (args[0] === 'version') process.stdout.write('28.0.0\\n');
if (args[0] === 'ps') {
  if (fs.existsSync(__dirname + '/slow-ps')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  process.stdout.write('leftover-id\\n');
}
if (args[0] === 'image') process.stdout.write('image-id\\n');
if (args[0] === 'network' && args[1] === 'ls') process.stdout.write('leftover-network\\n');
if (args[0] === 'network' && args[1] === 'rm' && fs.existsSync(__dirname + '/fail-network-rm')) {
  console.error('network is in use');
  process.exit(1);
}
if (args[0] === 'exec' && fs.existsSync(__dirname + '/slow-exec')) {
  fs.writeFileSync(__dirname + '/exec-pid', String(process.pid));
  setInterval(() => {}, 1000);
}
if (args[0] === 'start' && args[1] === '--attach') {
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
const versionCall = ['version', '--format', '{{.Server.Version}}'];
const exists = (path: string) => access(path).then(() => true, () => false);
const run = () => start({ directory: root, env, backlogBaseUrl: backlog.url });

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
    verify: none
`);
  await command('docker', fakeDocker());
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  backlog = await FakeBacklog.start();
  backlog.users = [AI, requester];
  backlog.sshUrl = await createRemote(root);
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
  await assert.rejects(start({ directory: join(root, 'none'), env: {} }), /root/);
  await assertNothingStarted();
});

test('設定に誤りがあれば、起動しない', async () => {
  await writeFile(configPath, 'pollSeconds: 60\n');
  await assert.rejects(run(), /設定に誤りがあります/);
  await assertNothingStarted();
});

for (const name of ['BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY', 'BACKLOG_AGENT_RUNNER_LLM_API_KEY'] as const) {
  for (const [state, value] of [['ない', undefined], ['空の', ''], ['空白だけの', ' \t\n']] as const) {
    test(`${name} が${state}ときは、名前を示して起動しない`, async () => {
      await assert.rejects(
        start({ directory: root, env: { ...env, [name]: value }, backlogBaseUrl: backlog.url }),
        (error: Error) => error.message.includes(name) && !error.message.includes(LLM_KEY),
      );
      await assertNothingStarted();
    });
  }
  for (const [position, value] of [['前', ` ${LLM_KEY}`], ['後ろ', `${LLM_KEY}\n`]] as const) {
    test(`${name} の${position}に空白があれば、値を出さずに、名前と理由を示して起動しない`, async () => {
      await assert.rejects(
        start({ directory: root, env: { ...env, [name]: value }, backlogBaseUrl: backlog.url }),
        (error: Error) => error.message.includes(name) && /前後に空白や改行が含まれています/.test(error.message) && !error.message.includes(LLM_KEY),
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

for (const version of ['27.5.1', 'dev']) {
  test(`Docker の版が ${version} なら、必要な版を示して起動しない`, async () => {
    await command('docker', `#!/bin/sh\necho ${version}\n`);
    backlog.failNext(401);
    await assert.rejects(run(), { message: `Docker 28.0 以降が必要です（現在は ${version}）` });
    assert.deepEqual(backlog.requests, []);
  });
}

for (const version of ['28.0.0', '29.1.0-rc.1']) {
  test(`Docker の版が ${version} なら、先へ進む`, async () => {
    await command('docker', `#!/bin/sh\necho ${version}\n`);
    backlog.failNext(401);
    await assert.rejects(run(), /401/);
  });
}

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
    { args: versionCall, work: ['old'] },
    { args: ['ps', '--all', '--quiet', '--filter', `label=backlog-agent-runner=${AI.id}`], work: ['old'] },
    { args: ['rm', '--force', 'leftover-id'], work: ['old'] },
    { args: ['network', 'ls', '--quiet', '--filter', `label=backlog-agent-runner=${AI.id}`], work: ['old'] },
    { args: ['network', 'rm', 'leftover-network'], work: ['old'] },
    { args: ['image', 'ls', '--quiet', '--no-trunc', baseImage], work: [] },
    { args: ['tag', baseImage, 'backlog-agent-runner-base:latest'], work: [] },
  ]);
  assert.deepEqual(await readdir(join(dataDir, 'work')), []);
  assert.deepEqual(await readdir(join(dataDir, 'logs')), ['old.log']);
});

for (const [name, isRemovable] of [
  ['消してから作業を始める', true], ['消せなくても、理由を出して作業を始める', false],
] as const) {
  test(`古い依頼のログを${name}`, async () => {
    const old = join(dataDir, 'logs', 'PROJ-1-20200101T000000000Z.log');
    await mkdir(isRemovable ? join(dataDir, 'logs') : old, { recursive: true });
    if (isRemovable) await writeFile(old, '');
    const { daemon, closed, output, stop } = await startWorkingDaemon();
    try {
      assert.equal(await exists(old), !isRemovable);
      daemon.kill('SIGTERM');
      await closed;
      assert.equal(/古いログを消せませんでした/.test(await output), !isRemovable);
    } finally {
      await stop();
    }
  });
}

function spawnDaemon() {
  const script = `import { start } from ${JSON.stringify(mainPath)};
    await start({ ...JSON.parse(process.argv[1]), env: process.env });`;
  const daemon = spawn(process.execPath, [
    '--input-type=module', '--eval', script, JSON.stringify({ directory: root, backlogBaseUrl: backlog.url }),
  ], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const closed = once(daemon, 'close');
  const output = Promise.all([text(daemon.stdout), text(daemon.stderr)]).then((texts) => texts.join(''));
  return { daemon, closed, output };
}

async function startWorkingDaemon() {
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
const comments = () => backlog.updates.map(({ comment }) => comment);
async function assertInterruptionReported(): Promise<void> {
  assert.deepEqual(comments(), [INTERRUPTED_COMMENT]);
  assert.equal(backlog.issues[0]!.assignee?.id, requester.id);
  assert.equal(await readCurrentIssue(root), undefined);
  assert.deepEqual(await readdir(join(dataDir, 'work')), []);
}
const callsAfter = async (count: number) => (await dockerCalls()).slice(count).map((call) => call.args);

for (const signal of signals) {
  test(`作業中に ${signal} を受けたら、コンテナを消し、途中で止まったことを報告して、担当者を依頼者に戻してから終わる`, async () => {
    const { daemon, closed, output, stop } = await startWorkingDaemon();
    try {
      const before = (await dockerCalls()).length;
      daemon.kill(signal);
      const [code, killedBy] = await closed;

      assert.deepEqual([code, killedBy], [0, null], await output);
      assert.match(await output, new RegExp(`\\d{4}-\\d\\d-\\d\\dT.*${signal}`));
      assert.deepEqual((await callsAfter(before)).slice(0, removalCalls.length), removalCalls);
      await assertInterruptionReported();
    } finally {
      await stop();
    }
  });
}

test('残ったネットワークを消せなければ、理由を出して起動を続ける', async () => {
  await writeFile(join(binDir, 'fail-network-rm'), '');
  const { daemon, output, closed } = spawnDaemon();
  try {
    await until(() => exists(join(dataDir, 'ready.json')));
    daemon.kill('SIGTERM');
    await closed;
    assert.match(await output, /残ったネットワークを消せませんでした: .*network is in use/);
  } finally {
    daemon.kill('SIGKILL');
  }
});

test('プロキシを待っているあいだに SIGTERM を受けたら、作業のコンテナを作らずに、途中で止まったことを報告して終わる', async () => {
  await writeFile(join(binDir, 'slow-exec'), '');
  backlog.issues = [issue({ createdUser: requester })];
  const { daemon, closed, output } = spawnDaemon();
  try {
    await until(() => exists(join(binDir, 'exec-pid')));
    const before = (await dockerCalls()).length;
    daemon.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null], await output);
    assert.deepEqual((await callsAfter(before)).slice(0, removalCalls.length), removalCalls);
    assert.ok(!(await dockerCalls()).some(({ args }) => args.at(-1) === 'run-agent'));
    await assertInterruptionReported();
  } finally {
    daemon.kill('SIGKILL');
    await killFakeContainer();
    if (await exists(join(binDir, 'exec-pid'))) killIfRunning(Number(await readFile(join(binDir, 'exec-pid'), 'utf8')));
  }
});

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
    assert.deepEqual((await callsAfter(before)).slice(0, removalCalls.length), removalCalls);
    await assertInterruptionReported();
  } finally {
    await stop();
  }
});

test('合図を受けて止まるときの報告に失敗したら、作業中の課題を覚えたまま、失敗として終わる', async () => {
  const { daemon, closed, output, stop } = await startWorkingDaemon();
  try {
    backlog.failNext(500, undefined, { method: 'PATCH', path: /\/issues\//, field: 'assigneeId' });
    daemon.kill('SIGTERM');
    assert.deepEqual(await closed, [1, null], await output);
    assert.equal(await readCurrentIssue(root), backlog.issues[0]!.issueKey);
  } finally {
    await stop();
  }
});

test('リポジトリの取得中に合図を受けたら、取得をやめ、途中で止まったことを報告して終わる', async () => {
  const pidFile = join(binDir, 'ssh.pid');
  const remote = backlog.sshUrl;
  await command('ssh', `#!/bin/sh
if [ ! -f '${binDir}/checked' ]; then
  touch '${binDir}/checked'
  exec git-upload-pack '${remote}'
fi
echo $$ > '${pidFile}.tmp'
mv '${pidFile}.tmp' '${pidFile}'
exec sleep 60
`);
  backlog.sshUrl = 'ssh://git@example.backlog.jp/PROJ/website.git';
  backlog.issues = [issue({ createdUser: requester })];
  const { daemon, closed, output } = spawnDaemon();
  try {
    await until(() => exists(pidFile));
    daemon.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null], await output);
    await assertInterruptionReported();
  } finally {
    daemon.kill('SIGKILL');
    if (await exists(pidFile)) killIfRunning(Number(await readFile(pidFile, 'utf8')));
  }
});

test('起動時の Git が動いているあいだに合図を受けたら、コンテナを消す前に、Git をグループごと止める', async () => {
  const pidFile = join(binDir, 'ssh.pid');
  const seenFile = join(binDir, 'seen');
  await command('ssh', `#!/bin/sh\necho $$ > '${pidFile}.tmp'\nmv '${pidFile}.tmp' '${pidFile}'\nexec sleep 60\n`);
  await command('docker', `#!/bin/sh
[ "$1" != version ] || echo 28.0.0
[ "$1" != image ] || echo image-id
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

test('ビルドの途中で合図を受けたら、ビルドを止めて終わる', async () => {
  const pidFile = join(binDir, 'build.pid');
  await command('docker', `#!/bin/sh
[ "$1" != version ] || echo 28.0.0
[ "$1" = build ] || exit 0
echo $$ > '${pidFile}.tmp'
mv '${pidFile}.tmp' '${pidFile}'
exec sleep 60
`);
  const { daemon, closed, output } = spawnDaemon();
  try {
    await until(() => exists(pidFile));
    daemon.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null], await output);
    assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' });
  } finally {
    daemon.kill('SIGKILL');
    if (await exists(pidFile)) killIfRunning(Number(await readFile(pidFile, 'utf8')));
  }
});

test('もう1つ動いていれば、コンテナを片付ける前に起動をやめる', async () => {
  const { stop } = await startWorkingDaemon();
  try {
    const before = (await dockerCalls()).length;
    await assert.rejects(run(), /すでに起動しています/);
    assert.deepEqual(await callsAfter(before), [versionCall]);
  } finally {
    await stop();
  }
});

test('設定したブランチがなければ、残ったコンテナを片付けてから、ビルドせずに起動をやめる', async () => {
  const text = await readFile(configPath, 'utf8');
  await writeFile(configPath, text.replace('targetBranch: main', 'targetBranch: none'));
  await assert.rejects(run(), /website に none ブランチがありません/);
  assert.deepEqual(await dockerSubcommands(), ['version', 'ps', 'rm', 'network', 'network']);
});

test('ブランチの設定に誤りがあっても、残ったコンテナを片付け、途中で止まった課題を報告してから起動をやめる', async () => {
  const text = await readFile(configPath, 'utf8');
  await writeFile(configPath, text.replace('baseBranch: main', 'baseBranch: none'));
  const target = issue({ createdUser: requester });
  backlog.issues = [target];
  await writeCurrentIssue(root, target.issueKey);
  mock.method(console, 'error', () => {});
  await assert.rejects(run(), /website に none ブランチがありません/);
  assert.deepEqual(await dockerSubcommands(), ['version', 'ps', 'rm', 'network', 'network']);
  assert.deepEqual(backlog.updates.map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
  assert.equal(target.assignee?.id, requester.id);
});

test('途中で止まったあとに、設定からプロジェクトを消し、dataDir を変えていても、報告してから待ち始める', async () => {
  const target = issue({ projectId: 99, issueKey: 'OLD-1', createdUser: requester });
  backlog.issues = [target];
  await writeCurrentIssue(root, 'OLD-1');
  const { daemon, closed } = spawnDaemon();
  try {
    await until(() => exists(join(dataDir, 'ready.json')));
    assert.deepEqual(backlog.updates.map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
    assert.equal(target.assignee?.id, requester.id);
  } finally {
    daemon.kill('SIGKILL');
    await closed;
  }
});

test('待っているあいだにイメージが消えていたら、課題に触れずに止まる', async () => {
  await command('docker', `#!/bin/sh
case "$1 $2" in
  'version --format') echo 28.0.0 ;;
  'image ls') echo image-id ;;
  'image inspect') echo "No such image: $5" >&2; exit 1 ;;
esac
`);
  backlog.issues = [issue({ createdUser: requester })];
  backlog.ignoreAssigneeChange = true;
  mock.method(console, 'error', () => {});
  await assert.rejects(run(), /No such image: image-id/);
  assert.deepEqual(backlog.updates, []);
  assert.equal(await readCurrentIssue(root), undefined);
});

test('報告したあとの後片付けに失敗して止まっても、途中で止まった課題として残さない', async () => {
  await command('docker', `#!/bin/sh
case "$1" in
  version) echo 28.0.0 ;;
  image) echo image-id ;;
  inspect) echo '{"Status":"exited","ExitCode":1,"Error":""}' ;;
  rm) echo permission denied >&2; exit 1 ;;
esac
`);
  backlog.issues = [issue({ createdUser: requester })];
  mock.method(console, 'error', () => {});
  await assert.rejects(run(), /コンテナ \S+ を消せません/);
  assert.equal(backlog.updates.length, 1);
  assert.equal(await readCurrentIssue(root), undefined);
});

test('待ち始めたら、アカウントの名前と対象を示し、ready.json に書く', async () => {
  const { daemon, output, closed } = spawnDaemon();
  try {
    await until(() => exists(join(dataDir, 'ready.json')));
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'ready.json'), 'utf8')), { pid: daemon.pid, account: AI.name });
    daemon.kill('SIGTERM');
    await closed;
    assert.match(await output, new RegExp(`\\+ account エージェント用アカウント: ${AI.name}\\n[\\s\\S]*\\+ ready 依頼の受け付けを開始しました（プロジェクト: PROJ）`));
  } finally {
    daemon.kill('SIGKILL');
  }
});

test('前回の ready.json は、待ち始める前に消す', async () => {
  await mkdir(dataDir);
  await writeFile(join(dataDir, 'ready.json'), '{"pid":1,"account":"old"}');
  backlog.failNext(401);
  await assert.rejects(run(), /401/);
  assert.equal(await exists(join(dataDir, 'ready.json')), false);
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
