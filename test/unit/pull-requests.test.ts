import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { BacklogClient } from '../../src/daemon/backlog.ts';
import { writePullRequests } from '../../src/daemon/pull-requests.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { project, pullRequest, pullRequestComment } from '../support/fixtures.ts';
import { git } from '../support/git.ts';

process.env.TZ = 'Asia/Tokyo';

let directory: string;
let backlog: FakeBacklog;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pull-requests-'));
  backlog = await FakeBacklog.start();
});
afterEach(async () => {
  await backlog.close();
  await rm(directory, { recursive: true });
});

async function written(): Promise<string> {
  const client = new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY });
  await writePullRequests(directory, { client, project, issueId: 1, branch: 'feature/PROJ-1' });
  return readFile(join(directory, 'pull-requests.md'), 'utf8');
}

test('PR がなければ、空のファイルを置く', async () => {
  assert.equal(await written(), '');
});

test('課題用ブランチの PR を、閉じた PR も含めて、状態、件名、説明、コメントの順に、古い順に書き出す', async () => {
  const at = { created: '2026-01-01T00:00:00Z', createdUser: { id: 1, name: 'alice' } };
  const many = Array.from({ length: 120 }, (_, index) => pullRequestComment({ ...at, content: `${index}番目` }));
  backlog.pullRequests = [
    pullRequest({ number: 4, summary: '営業時間を直す', description: '9時からに変えた。\n\n公開は1月10日以降' }),
    pullRequest({ number: 3, branch: 'feature/PROJ-2' }),
    pullRequest({ number: 1, summary: '前の件名', description: '前の説明', status: { id: 2, name: 'Closed' } }),
  ];
  backlog.pullRequestComments = new Map([
    [4, many],
    [3, [pullRequestComment({ content: 'ほかの課題' })]],
    [1, [pullRequestComment({ ...at, content: 'やり直してください' }), pullRequestComment({ content: '' }), pullRequestComment({ content: null })]],
  ]);
  const heading = '## 2026-01-01 09:00:00 GMT+09:00 alice\n\n';
  assert.equal(await written(), [
    '# PR #1（Closed）\n', '## 件名\n\n前の件名\n', '## 説明\n\n前の説明\n', `${heading}やり直してください\n`,
    '# PR #4（Open）\n', '## 件名\n\n営業時間を直す\n', '## 説明\n\n9時からに変えた。\n\n公開は1月10日以降\n',
    ...many.map(({ content }) => `${heading}${content}\n`),
  ].join('\n'));
});

test('行に付いたコメントには、その行を表示するコマンドを添える', async () => {
  const blob = async (text: string) => {
    await writeFile(join(directory, 'blob'), text);
    return git(directory, 'hash-object', '-w', 'blob');
  };
  await git(directory, 'init', '--quiet');
  const lines = Array.from({ length: 30 }, (_, index) => `${index + 1}行目`);
  const oldBlobId = await blob(`${lines.join('\n')}\n`);
  const newBlobId = await blob(`${lines.with(1, '直した2行目').join('\n')}\n`);
  backlog.pullRequests = [pullRequest({ number: 4 })];
  backlog.pullRequestComments = new Map([[4, [
    pullRequestComment({ content: 'この行を直す', filePath: 'src/a.pug', oldBlobId, newBlobId, position: 21 }),
    pullRequestComment({ content: '足した行', filePath: 'src/b.pug', newBlobId, position: 2 }),
    pullRequestComment({ content: '消した行', filePath: 'src/c.pug', oldBlobId, position: 2 }),
    pullRequestComment({ content: '', filePath: 'src/d.pug', newBlobId, position: 2 }),
  ]]]);
  const text = await written();
  assert.match(text, /ファイル `src\/a\.pug` の、次のコマンドで表示される行へのコメント\n[^]*?\n\nこの行を直す\n/);
  assert.doesNotMatch(text, /src\/d\.pug/);
  const commands = [...text.matchAll(/^ {4}(git .*)$/gm)].map((match) => match[1] ?? '');
  assert.deepEqual(
    commands.map((command) => execFileSync('sh', ['-c', command], { cwd: directory, encoding: 'utf8' })),
    [' 20行目\n', '直した2行目\n', '2行目\n'],
  );
});
