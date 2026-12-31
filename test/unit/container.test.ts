import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, mock, test } from 'node:test';
import {
  ContainerNotRemovedError, removeContainersBeforeExit, removeLeftoverContainers, runContainer, type ContainerOptions,
} from '../../src/daemon/container.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';

const originalPath = process.env.PATH;

let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'container-'));
});
after(async () => {
  process.env.PATH = originalPath;
  delete process.env.CONTAINER_TEST_SECRET;
  delete process.env.DOCKER_CONTAINER_TEST;
  await rm(directory, { recursive: true, force: true });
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

const runFake = (overrides: Partial<ContainerOptions> = {}, stopSignal?: AbortSignal) => runContainer({
  name: 'fake', label: 'label', image: 'image', command: ['true'], mounts: [], env: {}, network: 'none', memoryGb: 1,
  timeoutMs: 60_000, log: new RequestLog(join(directory, 'fake.log'), 'sk-test-0123456789'), ...overrides,
}, stopSignal);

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
  assert.deepEqual(await runFake({}, AbortSignal.abort()), {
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
