import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { BUNDLE_FILE, bundleOrFindProblem } from '../../src/daemon/bundle.ts';
import { Git } from '../../src/daemon/git.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { buildTestImage, containerExists, testImage } from '../support/docker.ts';
import { commitFile, git } from '../support/git.ts';

const branch = 'feature/PROJ-1';
let root: string;

async function createFixture() {
  const directory = await mkdtemp(join(root, 'case-'));
  const [remote, repository, other] = ['remote', 'repo', 'other'].map((name) => join(directory, name)) as [string, string, string];
  await git(root, 'init', '-q', '-b', 'main', remote);
  const startCommit = await commitFile(remote, 'base.txt');
  for (const each of [repository, other]) {
    await git(root, 'clone', '-q', remote, each);
    await git(each, 'switch', '-q', '-c', branch);
  }
  await commitFile(other, 'secret.txt');
  const commit = await commitFile(repository, 'a.txt');
  const outputDirectory = join(directory, 'bundle');
  await mkdir(outputDirectory);

  return {
    directory, repository, other, commit, outputDirectory,
    async bundleOrFindProblem() {
      const name = `bundle-test-${randomUUID()}`;
      try {
        return await bundleOrFindProblem({
          name, label: name, image: testImage, memoryGb: 1, log: new RequestLog(join(directory, 'log'), 'sk-test-0123456789'),
          repository, branch, outputDirectory,
        });
      } finally {
        assert.equal(await containerExists(name), false);
      }
    },
    importCommits: () => new Git().importCommits({
      url: remote, bareDirectory: join(directory, 'bare'), bundle: join(outputDirectory, BUNDLE_FILE), branch,
      startCommit, baseBranch: 'main', targetBranch: 'main', llmApiKey: 'sk-test-0123456789',
    }),
  };
}

describe('コミットし忘れの確認と、コミットの取り出し', { concurrency: true, timeout: 120_000 }, () => {
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'bundle-test-'));
    await buildTestImage();
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('課題用ブランチにすべてコミットしていて、残りが .gitignore の対象だけなら、コミットを取り出す', async () => {
    const { repository, bundleOrFindProblem, importCommits } = await createFixture();
    const commit = await commitFile(repository, '.gitignore', 'dist\n');
    await writeFile(join(repository, 'dist'), '');
    assert.equal(await bundleOrFindProblem(), undefined);
    assert.deepEqual(await importCommits(), { commit, hasNewCommits: true });
  });

  test('変更したファイルと新しいファイルを、日本語の名前のまま理由に書き、コミットしたあとなら取り出す', async () => {
    const { repository, bundleOrFindProblem, importCommits } = await createFixture();
    await appendFile(join(repository, 'a.txt'), '変更\n');
    await writeFile(join(repository, '営業時間.txt'), '');
    const problem = await bundleOrFindProblem() ?? '';
    assert.match(problem, /コミットしていない変更/);
    assert.match(problem, /^ M a\.txt$/m);
    assert.match(problem, /^\?\? 営業時間\.txt$/m);

    await git(repository, 'add', '.');
    const commit = await commitFile(repository, 'b.txt');
    assert.equal(await bundleOrFindProblem(), undefined);
    assert.equal((await importCommits()).commit, commit);
  });

  for (const [name, args] of [
    ['別のブランチ', ['switch', '-q', '-c', 'other']], ['ブランチから外れた状態', ['switch', '-q', '--detach']],
    ['名前を変えたブランチ', ['branch', '-m', 'renamed']],
  ] as const) {
    test(`${name}なら、課題用ブランチの名前を理由に書く`, async () => {
      const { repository, bundleOrFindProblem } = await createFixture();
      await git(repository, ...args);
      assert.match(await bundleOrFindProblem() ?? '', /feature\/PROJ-1/);
    });
  }

  test('細工された設定やフックがあっても、常駐マシンでは何も実行せずに、コミットを取り込む', async () => {
    const { directory, repository, commit, bundleOrFindProblem, importCommits } = await createFixture();
    const marker = join(directory, 'marker');
    const script = join(directory, 'planted');
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const hooks = join(repository, '.git', 'hooks');
    await rm(hooks, { recursive: true, force: true });
    await mkdir(hooks);
    for (const name of ['reference-transaction', 'post-checkout', 'pre-auto-gc', 'post-index-change']) await symlink(script, join(hooks, name));
    for (const key of ['core.sshCommand', 'uploadpack.packObjectsHook']) await git(repository, 'config', key, script);
    await git(repository, 'config', 'core.fsmonitor', `touch '${marker}'; false`);
    assert.equal(await bundleOrFindProblem(), undefined);
    assert.deepEqual(await importCommits(), { commit, hasNewCommits: true });
    assert.equal(existsSync(marker), false);
  });

  test('仕込まれたコマンドが取り出しのコンテナで動いても、外につながらず、作業のリポジトリを書き換えられない', async () => {
    const { repository, outputDirectory, bundleOrFindProblem } = await createFixture();
    await git(repository, 'config', 'core.fsmonitor', 'cat /proc/net/route > /out/route; touch /src/repo/planted; false');
    await bundleOrFindProblem();
    const route = await readFile(join(outputDirectory, 'route'), 'utf8');
    assert.match(route, /^Iface/);
    assert.doesNotMatch(route, /eth/);
    assert.equal(existsSync(join(repository, 'planted')), false);
  });

  for (const [name, trick] of [
    ['.git をリンクにする', async ({ directory, repository, other }) => {
      await rename(join(repository, '.git'), join(directory, 'moved'));
      await symlink(join(other, '.git'), join(repository, '.git'));
    }],
    ['.git をファイルにする', async ({ directory, repository, other }) => {
      await rename(join(repository, '.git'), join(directory, 'moved'));
      await writeFile(join(repository, '.git'), `gitdir: ${join(other, '.git')}\n`);
    }],
    ['alternates を書く', async ({ repository, other }) => {
      await writeFile(join(repository, '.git', 'objects', 'info', 'alternates'), `${join(other, '.git', 'objects')}\n`);
      await writeFile(join(repository, '.git', 'refs', 'heads', branch), `${await git(other, 'rev-parse', 'HEAD')}\n`);
    }],
    ['設定を壊す', ({ repository }) => appendFile(join(repository, '.git', 'config'), '[')],
  ] satisfies [string, (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>][]) {
    test(`常駐マシンの別のリポジトリを指しても壊しても、取り出せずに失敗する: ${name}`, async () => {
      const fixture = await createFixture();
      await trick(fixture);
      await assert.rejects(fixture.bundleOrFindProblem(), /^Error: 作業のリポジトリからコミットを取り出せません: (fatal|error): /);
    });
  }
});
