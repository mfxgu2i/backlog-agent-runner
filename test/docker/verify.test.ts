import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { baseImage, buildBaseImage } from '../../src/daemon/images.ts';
import { verify } from '../../src/daemon/verify.ts';
import { buildTestImage, containerExists, testImage } from '../support/docker.ts';
import { commitFile, git } from '../support/git.ts';

describe('検証', { concurrency: true, timeout: 120_000 }, () => {
  let root: string;
  let bareDirectory: string;
  let commit: string;

  before(async () => {
    await Promise.all([buildTestImage(), buildBaseImage()]);
    root = await mkdtemp(join(tmpdir(), 'verify-test-'));
    const seed = join(root, 'seed');
    bareDirectory = join(root, 'bare.git');
    await git(root, 'init', '-q', '-b', 'agent-result', seed);
    commit = await commitFile(seed, 'a.txt', 'expected\n');
    await git(root, 'clone', '-q', '--bare', seed, bareDirectory);
  });

  after(() => rm(root, { recursive: true, force: true }));

  async function verifyWith(command: string, overrides: { commit?: string; timeoutMs?: number } = {}) {
    const name = `verify-test-${randomUUID()}`;
    const path = join(root, `${name}.log`);
    const result = await verify({
      command, image: testImage, bareDirectory, commit, name, label: name, memoryGb: 1, timeoutMs: 60_000,
      log: new RequestLog(path, 'sk-test-0123456789'), proxy: { image: baseImage, allowedHosts: [] }, ...overrides,
    });
    assert.equal(await containerExists(name), false);
    return { ...result, logged: await readFile(path, 'utf8').catch(() => '') };
  }

  test('取り込んだコミットで検証する', async () => {
    assert.equal((await verifyWith('test "$(cat a.txt)" = expected')).kind, 'passed');
  });

  test('終了コードが0でなければ、出力の末尾を付けて不合格にする', async () => {
    const result = await verifyWith('echo 壊れたリンク; exit 3');
    assert.equal(result.kind, 'failed');
    assert.equal(result.kind === 'failed' && result.timedOut, false);
    assert.match(result.kind === 'failed' ? result.outputTail : '', /壊れたリンク/);
    assert.match(result.logged, /壊れたリンク/);
  });

  test('長い出力はログにすべて書き、末尾だけを返す', async () => {
    const result = await verifyWith('seq 1 200000; exit 1');
    assert.match(result.logged, /^1\n2\n/m);
    assert.match(result.kind === 'failed' ? result.outputTail : '', /^199961\n[\s\S]*\n200000$/);
  });

  test('時間切れは、出力の末尾を付けて不合格にする', async () => {
    const result = await verifyWith('echo 途中; sleep 60', { timeoutMs: 5000 });
    assert.equal(result.kind === 'failed' && result.timedOut, true);
    assert.match(result.kind === 'failed' ? result.outputTail : '', /途中/);
  });

  test('検証のコンテナからは、取り込んだリポジトリを書き換えられない', async () => {
    assert.equal((await verifyWith('touch /src/repo.git/x')).kind, 'failed');
  });

  test('検証コマンドから、npm の取得元には接続でき、LLM の API の中継には接続できない', async () => {
    const reach = (url: string) => `node -e "fetch('${url}').then(({ status }) => console.log(status), ({ cause }) => console.log(cause.code))"`;
    const { logged } = await verifyWith(`${reach('https://registry.npmjs.org/-/ping')}; ${reach('http://proxy:3129/')}`);
    assert.match(logged, /^200$/m);
    assert.match(logged, /^ECONNREFUSED$/m);
  });

  test('コミットを展開できなければ、検証コマンドを動かさず、Git の出力を付けて不合格にする', async () => {
    const result = await verifyWith('echo 動いた', { commit: '0'.repeat(40) });
    assert.equal(result.kind, 'failed');
    assert.match(result.logged, /fatal: /);
    assert.doesNotMatch(result.logged, /動いた/);
  });
});
