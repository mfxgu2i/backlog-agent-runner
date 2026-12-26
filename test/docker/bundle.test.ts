import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { bundleCommits } from '../../src/daemon/bundle.ts';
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

  return {
    directory, repository, other, commit,
    async importCommits() {
      const name = `bundle-test-${randomUUID()}`;
      try {
        const bundle = await bundleCommits({
          name, label: name, image: testImage, log: new RequestLog(join(directory, 'log'), 'sk-test-0123456789'),
          repository, branch, outputDirectory: join(directory, 'bundle'),
        });
        return await new Git().importCommits({
          url: remote, bareDirectory: join(directory, 'bare'), bundle, branch,
          startCommit, baseBranch: 'main', targetBranch: 'main', llmApiKey: 'sk-test-0123456789',
        });
      } finally {
        assert.equal(await containerExists(name), false);
      }
    },
  };
}

describe('コミットの取り出し', { concurrency: true, timeout: 120_000 }, () => {
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'bundle-test-'));
    await buildTestImage();
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('細工された設定やフックがあっても、常駐マシンでは何も実行せずに、コミットを取り込む', async () => {
    const { directory, repository, commit, importCommits } = await createFixture();
    const marker = join(directory, 'marker');
    const script = join(directory, 'planted');
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const hooks = join(repository, '.git', 'hooks');
    await rm(hooks, { recursive: true, force: true });
    await mkdir(hooks);
    for (const name of ['reference-transaction', 'post-checkout', 'pre-auto-gc', 'post-index-change']) await symlink(script, join(hooks, name));
    for (const key of ['core.fsmonitor', 'core.sshCommand', 'uploadpack.packObjectsHook']) await git(repository, 'config', key, script);
    assert.deepEqual(await importCommits(), { commit, hasNewCommits: true });
    assert.equal(existsSync(marker), false);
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
      await assert.rejects(fixture.importCommits(), /^Error: 作業のリポジトリからコミットを取り出せません: (fatal|error): /);
    });
  }
});
