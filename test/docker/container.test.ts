import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, mock, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  ContainerNotRemovedError, removeContainersBeforeExit, removeLeftoverContainers, runContainer, type ContainerOptions,
} from '../../src/daemon/container.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { buildTestImage, containerExists, testImage } from '../support/docker.ts';

const execFileAsync = promisify(execFile);
const uniqueName = () => `container-test-${randomUUID()}`;

let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'container-test-'));
});
after(() => rm(directory, { recursive: true, force: true }));

function prepare(script: string, overrides: Partial<ContainerOptions> = {}) {
  const name = uniqueName();
  const path = join(directory, `${name}.log`);
  const options: ContainerOptions = {
    name, label: name, image: testImage, command: ['sh', '-c', script], mounts: [], env: {}, network: 'none', memoryGb: 1,
    timeoutMs: 60_000, log: new RequestLog(path, 'sk-test-0123456789'), ...overrides,
  };
  return { options, logged: () => readFile(path, 'utf8') };
}

async function run(script: string, overrides: Partial<ContainerOptions> = {}, stopSignal?: AbortSignal) {
  const { options, logged } = prepare(script, overrides);
  const result = await runContainer(options, stopSignal);
  assert.equal(await containerExists(options.name), false);
  return { ...result, logged: await logged() };
}

async function processListWhile(running: Promise<unknown>): Promise<string> {
  let settled = false;
  const done = () => (settled = true);
  running.then(done, done);
  let list = '';
  while (!settled) {
    list += (await execFileAsync('ps', ['-axww', '-o', 'command'])).stdout;
    await sleep(100);
  }
  return list;
}

async function startDetached(t: TestContext, name: string, label: string): Promise<void> {
  t.after(() => execFileAsync('docker', ['rm', '--force', name]));
  await execFileAsync('docker', ['run', '--detach', '--name', name, '--label', label, testImage, 'sleep', '60']);
}

describe('コンテナの実行', { concurrency: true, timeout: 120_000 }, () => {
  before(buildTestImage);

  test('権限を外し、常駐プロセスと同じユーザー番号で動かす', async () => {
    const { logged } = await run('id -u; id -g; grep -E "CapBnd|CapEff|NoNewPrivs" /proc/self/status');
    assert.match(logged, new RegExp(`^${process.getuid?.()}\n${process.getgid?.()}\n`));
    assert.match(logged, /CapBnd:\s+0+$/m);
    assert.match(logged, /CapEff:\s+0+$/m);
    assert.match(logged, /NoNewPrivs:\s+1/);
  });

  test('メモリとプロセスの数に、上限を付ける', async () => {
    const { logged } = await run('cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max', { memoryGb: 0.5 });
    assert.equal(logged, `${512 * 1024 ** 2}\n4096\n`);
  });

  test('タイムゾーンを、常駐プロセスと同じにする', async () => {
    const { logged } = await run('echo "$TZ"');
    assert.equal(logged, `${Intl.DateTimeFormat().resolvedOptions().timeZone}\n`);
  });

  test('終了コードと出力の末尾を返し、標準出力と標準エラーをログへ書く', async () => {
    const result = await run('echo 1; sleep 1; echo 2 >&2; exit 3');
    assert.deepEqual(result, { exitCode: 3, timedOut: false, outputTail: '1\n2\n', logged: '1\n2\n' });
  });

  test('どこから出力しても、API キーをログの中で伏せ、常駐プロセスの標準エラーには出さない', async () => {
    const script = `import { runContainer } from ${JSON.stringify(new URL('../../src/daemon/container.ts', import.meta.url).href)};
      import { RequestLog } from ${JSON.stringify(new URL('../../src/daemon/request-log.ts', import.meta.url).href)};
      const { logPath, ...options } = JSON.parse(process.argv[1]);
      await runContainer({ ...options, log: new RequestLog(logPath, options.env.KEY) });`;
    const { options, logged } = prepare(
      'printf %s "$KEY" | head -c 9; sleep 1; echo err >&2; sleep 1; printf "%s\\n" "$KEY" | tail -c +10; echo "init=$KEY" > /proc/1/fd/2',
      { env: { KEY: 'sk-test-0123456789' } });
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      '--input-type=module', '--eval', script, JSON.stringify({ ...options, logPath: join(directory, `${options.name}.log`) }),
    ]);
    assert.deepEqual({ stdout, stderr }, { stdout: '', stderr: '' });
    const text = await logged();
    assert.doesNotMatch(text, /sk-test|0123456789|123456789/);
    assert.match(text, /^init=\*\*\*$/m);
    assert.match(text, /^\*\*\*$/m);
  });

  test('長い出力も、すべてログに書いてから戻る', async () => {
    const { logged, outputTail } = await run('seq 1 200000');
    assert.equal(logged, Array.from({ length: 200_000 }, (_, index) => `${index + 1}\n`).join(''));
    assert.ok(logged.endsWith(outputTail) && outputTail.length < 20_000);
  });

  test('network が none なら、外への経路がない', async () => {
    assert.doesNotMatch((await run('cat /proc/net/route')).logged, /eth/);
    assert.match((await run('cat /proc/net/route', { network: 'bridge' })).logged, /^eth0/m);
  });

  test('指定したフォルダだけを見せ、readOnly なら書き換えられない', async () => {
    const root = await mkdtemp(join(directory, 'mounts-'));
    await mkdir(join(root, 'read'));
    await mkdir(join(root, 'write'));
    const { exitCode } = await run('echo ok > /write/file && ! touch /read/file', {
      mounts: [
        { source: join(root, 'read'), target: '/read', readOnly: true },
        { source: join(root, 'write'), target: '/write', readOnly: false },
      ],
    });
    assert.equal(exitCode, 0);
    assert.equal(await readFile(join(root, 'write', 'file'), 'utf8'), 'ok\n');
  });

  test('環境変数の値を、docker の引数に出さない', async () => {
    const name = uniqueName();
    const running = run('echo "$GIVEN"; sleep 2', { name, env: { GIVEN: 'secret-key' } });
    const list = await processListWhile(running);
    assert.match(list, new RegExp(name));
    assert.doesNotMatch(list, /secret-key/);
    assert.match((await running).logged, /secret-key/);
  });

  test('時間の上限を超えたら、コンテナを消し、それまでの出力を返す', async () => {
    const result = await run('echo 途中; sleep 60', { timeoutMs: 5000 });
    assert.deepEqual(result, { exitCode: undefined, timedOut: true, outputTail: '途中\n', logged: '途中\n' });
  });

  test('合図で止めたら、コンテナを消し、時間切れにはしない', async () => {
    const { options, logged } = prepare('echo started; sleep 60');
    const controller = new AbortController();
    const running = runContainer(options, controller.signal);
    while (!(await logged().catch(() => '')).includes('started')) await sleep(50);
    controller.abort();
    assert.deepEqual(await running, { exitCode: undefined, timedOut: false, outputTail: 'started\n' });
    assert.equal(await containerExists(options.name), false);
  });

  for (const [title, overrides, stopSignal] of [
    ['時間切れになっても', { timeoutMs: 1 }, undefined],
    ['合図が届いていても', {}, AbortSignal.abort()],
  ] as const) {
    test(`コンテナができる前に${title}、残さずに戻る`, async () => {
      const startedAt = Date.now();
      const { timedOut } = await run('sleep 20', overrides, stopSignal);
      assert.equal(timedOut, stopSignal === undefined);
      assert.ok(Date.now() - startedAt < 15_000);
    });
  }

  test('イメージがなければ、取得せずに理由を付けて失敗する', async () => {
    await assert.rejects(run('true', { image: 'no-such-image:latest' }), /docker create に失敗しました: .*no-such-image/);
  });

  test('残ったコンテナのうち、同じラベルのものだけを消す', async (t) => {
    const [mine, others, label, otherLabel] = [uniqueName(), uniqueName(), uniqueName(), uniqueName()];
    await startDetached(t, mine, label);
    await startDetached(t, others, otherLabel);
    await removeLeftoverContainers(label);
    assert.equal(await containerExists(mine), false);
    assert.equal(await containerExists(others), true);
    await removeLeftoverContainers(label);
  });

});

test('終了前の片付けは、作っただけのコンテナも、動いているコンテナも消す', async (t) => {
  const [running, created, label] = [uniqueName(), uniqueName(), uniqueName()];
  await startDetached(t, running, label);
  await execFileAsync('docker', ['create', '--name', created, '--label', label, testImage, 'true']);
  removeContainersBeforeExit(label);
  assert.equal(await containerExists(running), false);
  assert.equal(await containerExists(created), false);
});

describe('docker コマンドの呼び出し', () => {
  const originalPath = process.env.PATH;
  after(() => {
    process.env.PATH = originalPath;
    delete process.env.CONTAINER_TEST_SECRET;
    delete process.env.DOCKER_CONTAINER_TEST;
  });

  async function fakeDocker(body: string, state: object = { Status: 'exited', ExitCode: 0, Error: '' }) {
    const bin = await mkdtemp(join(directory, 'bin-'));
    await writeFile(join(bin, 'docker'), `#!/bin/sh
echo "$@" >> '${bin}/calls'
[ "$1" != inspect ] || echo '${JSON.stringify(state)}'
${body}
`);
    await chmod(join(bin, 'docker'), 0o755);
    process.env.PATH = bin;
    return async () => (await readFile(join(bin, 'calls'), 'utf8')).trimEnd().split('\n');
  }

  const runFake = (overrides: Partial<ContainerOptions> = {}) => runContainer(prepare('true', { name: 'fake', ...overrides }).options);

  test('docker コマンドがなければ失敗にする', async () => {
    process.env.PATH = directory;
    await assert.rejects(runFake(), /ENOENT/);
    await assert.rejects(removeLeftoverContainers('none'), /ENOENT/);
  });

  test('作成、開始、確認、削除を順に行う', async () => {
    const calls = await fakeDocker('');
    assert.deepEqual(await runFake(), { exitCode: 0, timedOut: false, outputTail: '' });
    const [create, ...rest] = await calls();
    assert.match(create ?? '', /^create --init --pull never --name fake /);
    assert.deepEqual(rest, ['start --attach fake', 'inspect --format {{json .State}} fake', 'rm --force fake']);
  });

  for (const [title, state, expected] of [
    ['接続が切れて docker start だけが終わった', { Status: 'running', ExitCode: 0, Error: '' }, /最後まで動きませんでした（running）/],
    ['コンテナを開始できなかった', { Status: 'created', ExitCode: 127, Error: '開始できない理由' }, /最後まで動きませんでした（created）: 開始できない理由/],
  ] as const) {
    test(`${title}ときは、終わったことにせず、コンテナを消してから失敗にする`, async () => {
      const calls = await fakeDocker('', state);
      await assert.rejects(runFake(), expected);
      assert.equal((await calls()).at(-1), 'rm --force fake');
    });
  }

  test('コンテナを消せなければ、元の原因と合わせて、専用の例外で失敗にする', async () => {
    await fakeDocker(`[ "$1" != create ] || { echo '作れない' >&2; exit 1; }\n[ "$1" != rm ] || { echo 'daemon is gone' >&2; exit 1; }`);
    await assert.rejects(runFake(), (error: Error) => {
      assert.ok(error instanceof ContainerNotRemovedError);
      assert.match(error.message, /^コンテナ fake を消せません: .*daemon is gone\n元の原因: .*作れない$/);
      return true;
    });
  });

  test('途中で止めたコンテナを消すのは1回だけにし、受け付けた結果を失わない', async () => {
    const calls = await fakeDocker('[ "$1" != start ] || exec /bin/sleep 2');
    assert.deepEqual(await runContainer(prepare('true', { name: 'fake' }).options, AbortSignal.abort()), {
      exitCode: undefined, timedOut: false, outputTail: '',
    });
    assert.deepEqual((await calls()).filter((each) => each.startsWith('rm')), ['rm --force fake']);
  });

  test('終了前の片付けは、作っている途中のコンテナを、できる前にやめさせる', async () => {
    const created = join(directory, 'created');
    const calls = await fakeDocker(`[ "$1" != create ] || { /bin/sleep 1; echo > '${created}'; }`);
    const running = runFake();
    const settled = assert.rejects(running, /docker create に失敗しました/);
    while (!(await calls().catch(() => [''])).some((each) => each.startsWith('create'))) await sleep(20);
    removeContainersBeforeExit('label');
    await settled;
    await sleep(1500);
    await assert.rejects(readFile(created), { code: 'ENOENT' });
  });

  test('ログに書けなくても、コンテナを最後まで動かす', async () => {
    const printed = mock.method(console, 'error', () => {});
    await fakeDocker('[ "$1" != start ] || echo 出力');
    const log = new RequestLog(join(directory, 'none', 'x.log'), 'sk-test');
    assert.deepEqual(await runFake({ log }), { exitCode: 0, timedOut: false, outputTail: '出力\n' });
    assert.match(String(printed.mock.calls[0]?.arguments[0]), /ログに書けません: ENOENT/);
    printed.mock.restore();
  });

  test('docker には、決めた環境変数だけを渡す', async () => {
    const seen = join(directory, 'seen');
    await fakeDocker(`{ echo "[$1]"; /usr/bin/env; } >> '${seen}'`);
    process.env.CONTAINER_TEST_SECRET = 'daemon-secret';
    process.env.DOCKER_CONTAINER_TEST = 'passed';
    await runFake({ env: { GIVEN: 'value' } });
    const text = await readFile(seen, 'utf8');
    const [, create, start] = text.split(/^\[\w+\]$/m);
    assert.match(create ?? '', /^GIVEN=value$/m);
    assert.doesNotMatch(start ?? '', /GIVEN/);
    assert.match(start ?? '', /^DOCKER_CONTAINER_TEST=passed$/m);
    assert.match(start ?? '', /^HOME=/m);
    assert.doesNotMatch(text, /daemon-secret/);
  });
});
