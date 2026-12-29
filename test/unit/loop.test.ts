import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { BacklogClient, type Issue } from '../../src/daemon/backlog.ts';
import type { ProjectConfig } from '../../src/daemon/config.ts';
import { findNext, runLoop, type Next } from '../../src/daemon/loop.ts';
import type { IssueRequest } from '../../src/daemon/process-issue.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, comment, issue, issueRequest, requester } from '../support/fixtures.ts';

const project: ProjectConfig = {
  key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'npm test', projectSearch: true, allowedHosts: [],
};

class Stop extends Error {}

const work = (issueKey: string): Next => ({
  kind: 'work', request: issueRequest({ issue: issue({ issueKey }), project }),
});

function fakeDeps({ found, sleeps = 1, workError, releaseError }: {
  found: (Next | Error | undefined)[]; sleeps?: number; workError?: Error; releaseError?: Error;
}) {
  const events: string[] = [];
  const messages: string[] = [];
  let slept = 0;
  return {
    events,
    messages,
    async findNext() {
      assert.notEqual(found.length, 0, '用意した数より多く探しています');
      const next = found.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    async work(request: IssueRequest) {
      events.push(`work ${request.issue.issueKey}`);
      if (workError) throw workError;
    },
    async releaseWithoutRequester(target: Issue) {
      events.push(`release ${target.issueKey}`);
      if (releaseError) throw releaseError;
    },
    async sleep() {
      events.push('sleep');
      if ((slept += 1) === sleeps) throw new Stop();
    },
    log(message: string) {
      events.push('log');
      messages.push(message);
    },
  };
}

test('依頼が続くあいだは待たずに、1件ずつ処理する', async () => {
  const deps = fakeDeps({ found: [work('PROJ-1'), work('PROJ-2'), undefined] });
  await assert.rejects(runLoop(deps), Stop);
  assert.deepEqual(deps.events, ['work PROJ-1', 'work PROJ-2', 'sleep']);
});

test('依頼を探すのに失敗したら、ログに残して次の間隔でやり直す', async () => {
  const deps = fakeDeps({ found: [new Error('429'), work('PROJ-1'), undefined], sleeps: 2 });
  await assert.rejects(runLoop(deps), Stop);
  assert.deepEqual(deps.events, ['log', 'sleep', 'work PROJ-1', 'sleep']);
  assert.match(deps.messages[0] ?? '', /429/);
});

test('処理が例外を投げたら、次の依頼に進まずに止まる', async () => {
  const deps = fakeDeps({ found: [work('PROJ-1'), work('PROJ-2')], workError: new Error('報告できない') });
  await assert.rejects(runLoop(deps), /報告できない/);
  assert.deepEqual(deps.events, ['work PROJ-1']);
});

test('依頼者が分からなければ、作業せずに担当者を外す', async () => {
  const deps = fakeDeps({ found: [{ kind: 'noRequester', issue: issue({ issueKey: 'PROJ-1' }) }, undefined] });
  await assert.rejects(runLoop(deps), Stop);
  assert.deepEqual(deps.events, ['release PROJ-1', 'sleep']);
});

test('担当者を外せなければ、次の依頼に進まずに止まる', async () => {
  const deps = fakeDeps({
    found: [{ kind: 'noRequester', issue: issue({ issueKey: 'PROJ-1' }) }, work('PROJ-2')],
    releaseError: new Error('外せない'),
  });
  await assert.rejects(runLoop(deps), /外せない/);
  assert.deepEqual(deps.events, ['release PROJ-1']);
});

let backlog: FakeBacklog;
let client: BacklogClient;
const input = { projects: [{ id: 1, config: project }], ai: AI };

beforeEach(async () => {
  backlog = await FakeBacklog.start();
  backlog.users = [AI, requester];
  client = new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY });
});

afterEach(() => backlog.close());

test('担当の課題がなければ、何も返さない', async () => {
  assert.equal(await findNext(client, input), undefined);
});

test('すべてのコメントから依頼者を決めて、依頼を返す', async () => {
  const target = issue({ createdUser: AI });
  backlog.issues = [target];
  backlog.comments = [
    ...Array.from({ length: 100 }, () => comment()),
    comment({ createdUser: requester, changeLog: [{ field: 'assigner', newValue: AI.name, originalValue: null }] }),
  ];
  assert.deepEqual(await findNext(client, input), {
    kind: 'work',
    request: {
      issue: target, comments: backlog.comments, project, requester,
      requestedAt: '2026-01-01T00:00:00Z', textFormat: 'markdown',
    },
  });
});

test('担当者の変更がなければ、課題が作られた日時を、依頼された日時とする', async () => {
  const target = issue({ createdUser: requester, created: '2025-12-30T00:00:00Z' });
  backlog.issues = [target];
  backlog.comments = [comment({ createdUser: requester })];
  const found = await findNext(client, input);
  assert.equal(found?.kind === 'work' && found.request.requestedAt, '2025-12-30T00:00:00Z');
});

test('プロジェクトのテキスト整形の記法を、依頼に付ける', async () => {
  backlog.issues = [issue({ createdUser: requester })];
  backlog.textFormattingRule = 'backlog';
  const found = await findNext(client, input);
  assert.equal(found?.kind === 'work' && found.request.textFormat, 'backlog');
});

test('依頼者がメンバーでなければ、依頼者が分からない課題として返す', async () => {
  const target = issue({ createdUser: { id: 99, name: '抜けた人' } });
  backlog.issues = [target];
  assert.deepEqual(await findNext(client, input), { kind: 'noRequester', issue: target });
});

test('一覧の内容ではなく、取り直した課題で依頼を返す', async () => {
  const target = issue({ createdUser: requester, description: '直した本文' });
  backlog.issues = [target];
  backlog.staleList = [{ ...target, description: '古い本文' }];
  const next = await findNext(client, input);
  assert.equal(next?.kind === 'work' && next.request.issue.description, '直した本文');
});

for (const [name, createdUser] of [['依頼者が分かる', requester], ['依頼者が分からない', AI]] as const) {
  for (const [state, current] of [
    ['担当者が依頼者に戻った', { assignee: requester }],
    ['担当者が外れた', { assignee: null }],
    ['完了した', { status: { id: 4, name: '完了' } }],
  ] as const) {
    test(`${name}課題で、一覧が古いままでも、${state}課題は作業もコメントもせずに待つ`, async () => {
      const target = issue({ createdUser });
      backlog.staleList = [target];
      backlog.issues = [{ ...target, ...current }];
      const deps = {
        ...fakeDeps({ found: [], workError: new Stop(), releaseError: new Stop() }),
        findNext: () => findNext(client, input),
      };
      await assert.rejects(runLoop(deps), Stop);
      assert.deepEqual(deps.events, ['sleep']);
      assert.deepEqual(backlog.updates, []);
    });
  }
}

for (const [name, failingPath] of [
  ['課題の一覧', /\/issues$/], ['課題', /\/issues\/[^/]+$/], ['コメント', /\/comments$/], ['メンバー', /\/users$/],
] as const) {
  test(`${name}の取得に失敗したら、例外を投げる`, async () => {
    backlog.issues = [issue({ createdUser: requester })];
    const original = globalThis.fetch;
    const fetching = (url: URL, init: RequestInit) => {
      if (failingPath.test(url.pathname)) backlog.failNext(500);
      return original(url, init);
    };
    globalThis.fetch = fetching as typeof fetch;
    try {
      await assert.rejects(findNext(client, input), /500/);
    } finally {
      globalThis.fetch = original;
    }
  });
}

test('設定にないプロジェクトの課題が返ってきたら、作業の対象にしない', async () => {
  backlog.issues = [issue({ projectId: 2, createdUser: requester })];
  client.findOldestOpenIssue = async () => backlog.issues[0];
  await assert.rejects(findNext(client, input), /設定にないプロジェクト/);
});
