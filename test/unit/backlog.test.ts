import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { BacklogClient, isOpen } from '../../src/daemon/backlog.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, comment, document, issue, project, pullRequest } from '../support/fixtures.ts';

let backlog: FakeBacklog;
let client: BacklogClient;

beforeEach(async () => {
  backlog = await FakeBacklog.start();
  client = new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY });
});
afterEach(() => backlog.close());

const oneTo = (length: number) => Array.from({ length }, (_, index) => index + 1);
const failsWith = (pattern: RegExp) => (error: Error) => {
  assert.match(error.message, pattern);
  assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /secret-key|apiKey/);
  return true;
};

test('完了していない課題のうち、更新が最も古いものを選ぶ', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', status: { id: 4, name: '完了' } }), issue({ issueKey: 'PROJ-2' }), issue({ issueKey: 'PROJ-3' })];
  assert.equal((await client.findOldestOpenIssue([1], AI.id))?.issueKey, 'PROJ-2');
  assert.deepEqual(backlog.lastQuery('/issues'), {
    'projectId[]': '1', 'assigneeId[]': String(AI.id), sort: 'updated', order: 'asc', count: '100', offset: '0',
  });
});

test('完了した課題が100件より多くても、次のページから選ぶ', async () => {
  backlog.issues = [...Array.from({ length: 100 }, () => issue({ status: { id: 4, name: '完了' } })), issue({ issueKey: 'PROJ-200' })];
  assert.equal((await client.findOldestOpenIssue([1], AI.id))?.issueKey, 'PROJ-200');
});

test('複数のプロジェクトをまとめて探し、なければ undefined を返す', async () => {
  backlog.issues = [issue({ projectId: 2, issueKey: 'OTHER-1' })];
  assert.equal((await client.findOldestOpenIssue([1, 2], AI.id))?.issueKey, 'OTHER-1');
  backlog.issues = [issue({ status: { id: 4, name: '完了' } })];
  assert.equal(await client.findOldestOpenIssue([1, 2], AI.id), undefined);
});

test('課題を1件取得する', async () => {
  const target = issue({ issueKey: 'PROJ-1' });
  backlog.issues = [issue({ issueKey: 'PROJ-2' }), target];
  assert.deepEqual(await client.getIssue('PROJ-1'), target);
  assert.deepEqual(backlog.requests.map((each) => `${each.method} ${each.path}`), ['GET /api/v2/issues/PROJ-1']);
});

for (const minIdIsInclusive of [false, true]) {
  test(`250件のコメントを、重なりなく古い順にすべて返す（minId がその ID を含む: ${minIdIsInclusive}）`, async () => {
    backlog.minIdIsInclusive = minIdIsInclusive;
    backlog.comments = Array.from({ length: 250 }, (_, index) => comment({ id: index + 1 }));
    const ids = (await client.getIssueComments('PROJ-1')).map((each) => each.id);
    assert.deepEqual(ids, oneTo(250));
    assert.equal(backlog.requests[0]?.path, '/api/v2/issues/PROJ-1/comments');
    assert.deepEqual(backlog.requests[0]?.query, { order: 'asc', count: '100' });
  });
}

test('コメントと担当者の変更を1回の更新で送る', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  await client.commentAndAssign('PROJ-1', '報告', 20);
  assert.deepEqual(backlog.updates, [{ comment: '報告', assigneeId: '20' }]);
  assert.equal(backlog.requests.length, 1);
  assert.equal(backlog.requests[0]?.method, 'PATCH');
  assert.equal(backlog.requests[0]?.path, '/api/v2/issues/PROJ-1');
  assert.match(backlog.requests[0]?.contentType ?? '', /^application\/x-www-form-urlencoded/);
  assert.deepEqual(backlog.requests[0]?.query, {});
});

test('コメントを付けて、状態を処理中にする', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  await client.commentAndStart('PROJ-1', '始めます');
  assert.deepEqual(backlog.updates, [{ comment: '始めます', statusId: '2' }]);
  assert.equal(backlog.requests.length, 1);
  assert.equal(backlog.issues[0]?.status.id, 2);
});

test('課題にコメントだけを付ける', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  await client.comment('PROJ-1', '報告 & 記号');
  const { method, path, body } = backlog.requests.at(-1)!;
  assert.deepEqual({ method, path, body }, {
    method: 'POST', path: '/api/v2/issues/PROJ-1/comments', body: { content: '報告 & 記号' },
  });
});

test('担当者が null なら、空文字を送って外す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  await client.commentAndAssign('PROJ-1', '報告', null);
  assert.deepEqual(backlog.updates, [{ comment: '報告', assigneeId: '' }]);
});

test('Backlog が拒む4バイトの文字を、コメントでも PR でも〓に置き換えて送る', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  await client.commentAndAssign('PROJ-1', '🤖 𠮷野さんへ ☀', 20);
  assert.equal(backlog.updates[0]?.comment, '〓 〓野さんへ ☀');
  await client.createPullRequest(project, {
    summary: '🎉件名', description: '説明🤖', branch: 'feature/PROJ-1', issueId: 1, assigneeId: 20,
  });
  const { summary, description } = backlog.requests.at(-1)!.body;
  assert.deepEqual({ summary, description }, { summary: '〓件名', description: '説明〓' });
});

test('更新のあとも担当者が変わっていなければ失敗する', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  backlog.ignoreAssigneeChange = true;
  await assert.rejects(client.commentAndAssign('PROJ-1', '報告', 20), /担当者/);
  await assert.rejects(client.commentAndAssign('PROJ-1', '報告', null), /担当者/);
});

test('自分、プロジェクト、参加者、リポジトリを取得する', async () => {
  backlog.projectId = 7;
  assert.deepEqual(await client.getMyself(), AI);
  assert.deepEqual(await client.getProject('PROJ'), {
    id: 7, projectKey: 'PROJ', textFormattingRule: 'markdown', useDocument: true,
  });
  assert.deepEqual(await client.getProjectUsers('PROJ'), [{ ...AI }]);
  assert.equal(await client.getRepositorySshUrl(project), backlog.sshUrl);
  assert.deepEqual(await client.getRepositories('PROJ'), [{ name: 'website', sshUrl: backlog.sshUrl }]);
  assert.deepEqual(backlog.requests.map((each) => `${each.method} ${each.path}`), [
    'GET /api/v2/users/myself',
    'GET /api/v2/projects/PROJ',
    'GET /api/v2/projects/PROJ/users',
    'GET /api/v2/projects/PROJ/git/repositories/website',
    'GET /api/v2/projects/PROJ/git/repositories',
  ]);
});

test('添付ファイルの中身をそのまま返す', async () => {
  const content = new Uint8Array([0, 255, 128, 10]);
  backlog.attachments.set(5, content);
  assert.deepEqual(new Uint8Array(await client.downloadAttachment('PROJ-1', 5)), content);
  assert.equal(backlog.requests[0]?.path, '/api/v2/issues/PROJ-1/attachments/5');
});

test('課題に関連付いた、課題用ブランチから統合先への PR を、閉じたものも含めて、すべてのページから番号順に返す', async () => {
  backlog.pullRequests = [
    pullRequest({ number: 200 }),
    ...Array.from({ length: 100 }, () => pullRequest({ branch: 'feature/PROJ-9' })),
    pullRequest({ number: 3, base: 'main' }),
    pullRequest({ number: 4, issue: { id: 2 } }),
    pullRequest({ number: 5, issue: null }),
    pullRequest({ number: 2, status: { id: 3, name: 'Merged' } }),
    pullRequest({ number: 1, status: { id: 2, name: 'Closed' } }),
  ];
  const found = await client.getPullRequests(project, { issueId: 1, branch: 'feature/PROJ-1' });
  assert.deepEqual(found.map((each) => [each.number, isOpen(each)]), [[1, false], [2, false], [200, true]]);
  assert.deepEqual(backlog.lastQuery('/pullRequests'), { 'issueId[]': '1', count: '100', offset: '100' });
  assert.deepEqual(await client.getPullRequests(project, { issueId: 1, branch: 'feature/PROJ-2' }), []);
});

test('PR を作って番号を返し、ページの URL を組み立てる', async () => {
  backlog.pullRequests = [pullRequest({ number: 4 })];
  const number = await client.createPullRequest(project, {
    summary: '件名', description: '説明 & 詳細', branch: 'feature/PROJ-2', issueId: 2, assigneeId: 20,
  });
  assert.equal(number, 5);
  assert.equal(backlog.requests[0]?.path, '/api/v2/projects/PROJ/git/repositories/website/pullRequests');
  assert.deepEqual(backlog.requests[0]?.body, {
    summary: '件名', description: '説明 & 詳細', base: 'staging', branch: 'feature/PROJ-2', issueId: '2', assigneeId: '20',
  });
  assert.equal(client.pullRequestUrl(project, 5), `${backlog.url}/git/PROJ/website/pullRequests/5`);
});

test('PR の件名と説明だけを置き換える', async () => {
  backlog.pullRequests = [pullRequest({ number: 4 })];
  await client.updatePullRequest(project, 4, { summary: '件名', description: '説明' });
  assert.equal(backlog.requests[0]?.method, 'PATCH');
  assert.equal(backlog.requests[0]?.path, '/api/v2/projects/PROJ/git/repositories/website/pullRequests/4');
  assert.deepEqual(backlog.requests[0]?.body, { summary: '件名', description: '説明' });
});

test('エラーの文に、応答の本文をそのまま載せ、API キーは含めない', async () => {
  for (const [body, expected] of [
    [{ errors: [{ message: '偽のエラー' }] }, /^GET \/api\/v2\/users\/myself が 500 を返しました: .*偽のエラー/],
    [`<html>/users/myself?apiKey=${FakeBacklog.API_KEY}</html>`, /500 を返しました: <html>\/users\/myself\?apiKey=\*\*\*<\/html>$/],
  ] as const) {
    backlog.failNext(500, body);
    await assert.rejects(client.getMyself(), (error: Error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /secret-key/);
      return true;
    });
  }
});

test('ヘッダーに使えない文字が API キーにあっても、エラーに API キーを含めない', async () => {
  const broken = new BacklogClient({ baseUrl: backlog.url, apiKey: 'secret-key\nrest' });
  await assert.rejects(broken.getMyself(), failsWith(/GET \/api\/v2\/users\/myself に失敗しました（TypeError）/));
});

test('接続できなければ、メソッドとパスと理由を伝える', async () => {
  const closed = await FakeBacklog.start();
  await closed.close();
  const unreachable = new BacklogClient({ baseUrl: closed.url, apiKey: FakeBacklog.API_KEY });
  await assert.rejects(unreachable.getMyself(), failsWith(/GET \/api\/v2\/users\/myself.*ECONNREFUSED/));
});

test('30秒で打ち切る', async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const mocked = t.mock.method(AbortSignal, 'timeout', () => timeout(50));
  backlog.hangNext();
  await assert.rejects(client.getMyself(), failsWith(/GET \/api\/v2\/users\/myself.*TimeoutError/));
  assert.deepEqual(mocked.mock.calls[0]?.arguments, [30_000]);
});

test('添付ファイルのダウンロードは、5分まで待つ', async (t) => {
  const mocked = t.mock.method(AbortSignal, 'timeout');
  backlog.attachments.set(5, new Uint8Array([1]));
  await client.downloadAttachment('PROJ-1', 5);
  assert.deepEqual(mocked.mock.calls[0]?.arguments, [300_000]);
});

test('ドキュメントの階層から、ゴミ箱の外にあるものだけを返す', async () => {
  backlog.activeDocuments = [{ id: 'a', name: '公式サイト', children: [{ id: 'b', name: '公開の手順' }] }];
  backlog.trashedDocuments = [{ id: 'c', name: '捨てた手順' }];
  assert.deepEqual(await client.getActiveDocuments(1), backlog.activeDocuments);
  assert.deepEqual(backlog.lastQuery('/documents/tree'), { projectIdOrKey: '1' });
});

test('ドキュメントが1件もなく、階層に子の項目がなければ、空の一覧を返す', async () => {
  backlog.activeDocuments = undefined;
  assert.deepEqual(await client.getActiveDocuments(1), []);
});

test('ドキュメントの機能を使っていなければ、階層を取得せずに空の一覧を返す', async () => {
  backlog.useDocument = false;
  assert.deepEqual(await client.getActiveDocuments(1), []);
  assert.equal(backlog.lastQuery('/documents/tree'), undefined);
});

test('課題を、語を含むものだけ、更新の新しい順に、指定した件数まで探す', async () => {
  const target = issue({ description: '湯めぐりの手順' });
  backlog.issues = [issue(), target];
  assert.deepEqual(await client.searchIssues(1, '湯めぐり', 20), [target]);
  assert.deepEqual(backlog.lastQuery('/issues'), {
    'projectId[]': '1', keyword: '湯めぐり', sort: 'updated', order: 'desc', count: '20',
  });
});

test('ドキュメントを、並べ方を指定せずに、指定した件数まで探す', async () => {
  const target = document({ plain: '湯めぐりの手順' });
  backlog.documents = [document(), target];
  assert.deepEqual(await client.searchDocuments(1, '湯めぐり', 20), [target]);
  assert.deepEqual(backlog.lastQuery('/documents'), {
    'projectId[]': '1', keyword: '湯めぐり', offset: '0', count: '20',
  });
});

test('ドキュメントを1件取得する', async () => {
  const target = document();
  backlog.documents = [document(), target];
  assert.deepEqual(await client.getDocument(target.id), target);
});
