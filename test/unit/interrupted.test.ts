import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { BacklogClient } from '../../src/daemon/backlog.ts';
import { reportInterrupted } from '../../src/daemon/interrupted.ts';
import { INTERRUPTED_COMMENT, INTERRUPTED_WITHOUT_REQUESTER_COMMENT } from '../../src/daemon/messages.ts';
import { currentIssueFile, readCurrentIssue, writeCurrentIssue } from '../../src/daemon/state-files.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, issue, requester } from '../support/fixtures.ts';

let backlog: FakeBacklog;
let directory: string;
let messages: string[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'interrupted-'));
  backlog = await FakeBacklog.start();
  backlog.users = [AI, requester];
  messages = [];
});

afterEach(async () => {
  await backlog.close();
  await rm(directory, { recursive: true, force: true });
});

const report = () => reportInterrupted({
  client: new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY }),
  ai: AI, directory, log: (message) => messages.push(message),
});

const updates = () => backlog.updates.map(({ comment, assigneeId }) => ({ comment, assigneeId }));

test('担当者がエージェント用アカウントのままなら、報告して依頼者に戻し、ファイルを消す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester })];
  await writeCurrentIssue(directory, 'PROJ-1');
  await report();
  assert.deepEqual(updates(), [{ comment: INTERRUPTED_COMMENT, assigneeId: String(requester.id) }]);
  assert.equal(await readCurrentIssue(directory), undefined);
  assert.match(messages.join('\n'), /PROJ-1/);
});

test('依頼者が分からなければ、担当者を外して報告する', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: AI })];
  await writeCurrentIssue(directory, 'PROJ-1');
  await report();
  assert.deepEqual(updates(), [{ comment: INTERRUPTED_WITHOUT_REQUESTER_COMMENT, assigneeId: '' }]);
  assert.equal(await readCurrentIssue(directory), undefined);
});

for (const [name, overrides] of [
  ['担当者が変わっていれば', { assignee: requester }], ['完了していれば', { status: { id: 4, name: '完了' } }],
] as const) {
  test(`${name}、何も書かずにファイルを消す`, async () => {
    backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester, ...overrides })];
    await writeCurrentIssue(directory, 'PROJ-1');
    await report();
    assert.deepEqual(updates(), []);
    assert.equal(await readCurrentIssue(directory), undefined);
  });
}

test('課題を取得できないか、報告に失敗したら、理由とファイルの場所を示し、ファイルを残す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester })];
  await writeCurrentIssue(directory, 'PROJ-1');
  for (const method of ['GET', 'PATCH']) {
    backlog.failNext(500, undefined, { method, path: /\/issues\/PROJ-1$/ });
    await assert.rejects(report(), (error: Error) =>
      error.message.includes('500') && error.message.includes(currentIssueFile(directory)));
    assert.equal(await readCurrentIssue(directory), 'PROJ-1');
  }
});

test('ファイルがなければ、Backlog に何も問い合わせない', async () => {
  await report();
  assert.deepEqual(backlog.requests, []);
});
