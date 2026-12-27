import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { findUncommitted } from '../../src/daemon/uncommitted.ts';
import { buildTestImage, containerExists, testImage } from '../support/docker.ts';
import { commitFile, git } from '../support/git.ts';

const branch = 'feature/PROJ-1';
let root: string;

async function createRepository() {
  const directory = await mkdtemp(join(root, 'case-'));
  const repository = join(directory, 'repo');
  await git(root, 'init', '-q', '-b', branch, repository);
  await commitFile(repository, 'a.txt');
  return {
    directory, repository,
    async problem() {
      const name = `uncommitted-test-${randomUUID()}`;
      try {
        return await findUncommitted({
          name, label: name, image: testImage, log: new RequestLog(join(directory, 'log'), 'sk-test-0123456789'),
          repository, branch,
        });
      } finally {
        assert.equal(await containerExists(name), false);
      }
    },
  };
}

describe('コミットし忘れの確認', { concurrency: true, timeout: 120_000 }, () => {
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'uncommitted-test-'));
    await buildTestImage();
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('課題用ブランチにすべてコミットしていて、残りが .gitignore の対象だけなら、問題はない', async () => {
    const { repository, problem } = await createRepository();
    await writeFile(join(repository, '.gitignore'), 'dist\n');
    await git(repository, 'add', '.gitignore');
    await git(repository, 'commit', '-q', '-m', 'ignore');
    await writeFile(join(repository, 'dist'), '');
    assert.equal(await problem(), undefined);
  });

  test('変更したファイルと新しいファイルを、日本語の名前のまま理由に書く', async () => {
    const { repository, problem } = await createRepository();
    await appendFile(join(repository, 'a.txt'), '変更\n');
    await writeFile(join(repository, '営業時間.txt'), '');
    const found = await problem();
    assert.match(found ?? '', /コミットしていない変更/);
    assert.match(found ?? '', /^ M a\.txt$/m);
    assert.match(found ?? '', /^\?\? 営業時間\.txt$/m);
  });

  for (const [name, args] of [
    ['別のブランチ', ['switch', '-q', '-c', 'other']], ['ブランチから外れた状態', ['switch', '-q', '--detach']],
  ] as const) {
    test(`${name}なら、課題用ブランチの名前を理由に書く`, async () => {
      const { repository, problem } = await createRepository();
      await git(repository, ...args);
      await commitFile(repository, 'b.txt');
      assert.match(await problem() ?? '', /feature\/PROJ-1/);
    });
  }

  test('細工された設定があっても、常駐マシンでは何も実行しない', async () => {
    const { directory, repository, problem } = await createRepository();
    const marker = join(directory, 'marker');
    await git(repository, 'config', 'core.fsmonitor', `touch '${marker}'; false`);
    assert.equal(await problem(), undefined);
    assert.equal(existsSync(marker), false);
  });

  test('リポジトリとして読めなければ、理由を付けて失敗する', async () => {
    const { repository, problem } = await createRepository();
    await rm(join(repository, '.git'), { recursive: true });
    await assert.rejects(problem(), /コミットし忘れた変更を調べられません[^]*not a git repository/);
  });
});
