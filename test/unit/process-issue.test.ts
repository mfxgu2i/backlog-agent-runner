import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { processIssue, type IssueRequest, type Outcome, type Steps, type Workspace } from '../../src/daemon/process-issue.ts';
import { ContainerNotRemovedError } from '../../src/daemon/container.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';
import type { SubmitRequest } from '../../src/shared/exchange.ts';
import { AI, issue, requester } from '../support/fixtures.ts';

const request: IssueRequest = {
  issue: issue({ issueKey: 'PROJ-1' }),
  comments: [],
  project: { key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'npm test' },
  requester,
};
const running = new AbortController().signal;
const limits = { workMinutes: 60, verifyMinutes: 15, usd: 5 };
const workspace: Workspace = {
  directory: '/work', repo: '/work/repo', materials: '/work/materials', requests: '/work/requests',
  responses: '/work/responses', bundle: '/work/bundle', bare: '/work/bare', branch: 'feature/PROJ-1',
  log: new RequestLog('/nonexistent/log', 'sk-test'),
};
const origin = { repositoryUrl: 'url', startCommit: 's' };
const submit: SubmitRequest = { tool: 'submit', arguments: { title: '件名', description: '説明', report: '報告' } };

let logged: string[];
beforeEach(() => {
  logged = [];
  mock.method(RequestLog.prototype, 'line', (message: string) => logged.push(message));
});

function fakeSteps(overrides: Partial<Steps> = {}): Steps & { calls: string[]; reported: Outcome[] } {
  const calls: string[] = [];
  const reported: Outcome[] = [];
  const steps: Steps = {
    createWorkspace: () => workspace,
    announceStart: async () => {},
    prepare: async () => origin,
    runAgent: async () => ({ accepted: submit, exitCode: 0, timedOut: false, cancelled: false }),
    importCommits: async () => ({ commit: 'c', hasNewCommits: true }),
    hasOnlyClosedPullRequests: async () => false,
    verify: async () => ({ kind: 'passed', command: 'npm test' }),
    isCancelled: async () => false,
    push: async () => {},
    openPullRequest: async () => ({ url: 'url', change: 'created' }),
    report: async () => {},
    discard: async () => {},
    ...overrides,
  };
  const recorded = Object.fromEntries(Object.entries(steps).map(([name, step]) => [name, (...args: unknown[]) => {
    if (name !== 'createWorkspace') calls.push(name);
    if (name === 'report') reported.push(args[2] as Outcome);
    return (step as (...args: unknown[]) => unknown)(...args);
  }])) as Steps;
  return { ...recorded, calls, reported };
}

function failureReason(steps: { reported: Outcome[] }): string {
  const [outcome] = steps.reported;
  assert.equal(outcome?.kind, 'failure');
  return outcome.reason;
}

test('段階を順に進めて、始まりをログに書き、PR を報告する', async () => {
  const steps = fakeSteps();
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls, ['announceStart', 'prepare', 'runAgent', 'importCommits', 'verify', 'isCancelled', 'push', 'openPullRequest', 'report', 'discard']);
  assert.deepEqual(logged, ['準備', '作業', '取り込み', '検証', 'push', 'PR の作成か更新'].map((stage) => `${stage}: 開始`));
  assert.deepEqual(steps.reported, [{
    kind: 'pullRequest', url: 'url', change: 'created', report: '報告',
  }]);
});

for (const [name, commit, isUnchanged, change] of [
  ['コミットが増えたか', 'c', false, 'updated'],
  ['コミットが増えていないか', origin.startCommit, true, 'unchanged'],
] as const) {
  test(`${name}を PR の段階に伝え、その結果を報告する`, async () => {
    const given: unknown[] = [];
    const steps = fakeSteps({
      importCommits: async () => ({ commit, hasNewCommits: true }),
      openPullRequest: async (...args) => {
        given.push(args.at(-1));
        return { url: 'url', change };
      },
    });
    await processIssue(request, steps, limits, running);
    assert.deepEqual(given, [{ isUnchanged }]);
    const [outcome] = steps.reported;
    assert.equal(outcome?.kind === 'pullRequest' && outcome.change, change);
  });
}

test('作業中に取り消されたら、取り込まずに報告する', async () => {
  const steps = fakeSteps({ runAgent: async () => ({ accepted: undefined, exitCode: undefined, timedOut: false, cancelled: true }) });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls, ['announceStart', 'prepare', 'runAgent', 'report', 'discard']);
  assert.deepEqual(steps.reported, [{ kind: 'cancelled' }]);
});

test('検証のあとに取り消されていたら、push せずに報告する', async () => {
  const steps = fakeSteps({ isCancelled: async () => true });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls.slice(-4), ['verify', 'isCancelled', 'report', 'discard']);
  assert.deepEqual(steps.reported, [{ kind: 'cancelled' }]);
});

test('質問なら、取り込まずに報告する', async () => {
  const steps = fakeSteps({ runAgent: async () => ({ accepted: { tool: 'ask', arguments: { question: '質問' } }, exitCode: 0, timedOut: false, cancelled: false }) });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls, ['announceStart', 'prepare', 'runAgent', 'report', 'discard']);
  assert.deepEqual(steps.reported, [{ kind: 'question', question: '質問' }]);
});

test('新しいコミットがなければ、検証も push もしない', async () => {
  const steps = fakeSteps({ importCommits: async () => ({ commit: 'c', hasNewCommits: false }) });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.reported, [{ kind: 'noChange', hasClosedPullRequest: false, report: '報告' }]);
  assert.ok(!steps.calls.includes('verify') && !steps.calls.includes('push'));
});

const unchangedImport = async () => ({ commit: origin.startCommit, hasNewCommits: true });

test('今回の作業でコミットが増えず、閉じた PR しかなければ、検証も push もせずに、そのことを報告する', async () => {
  const steps = fakeSteps({ importCommits: unchangedImport, hasOnlyClosedPullRequests: async () => true });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls, ['announceStart', 'prepare', 'runAgent', 'importCommits', 'hasOnlyClosedPullRequests', 'report', 'discard']);
  assert.deepEqual(steps.reported, [{ kind: 'noChange', hasClosedPullRequest: true, report: '報告' }]);
});

test('今回の作業でコミットが増えていなくても、閉じた PR だけでなければ、push と PR の作成に進む', async () => {
  const steps = fakeSteps({ importCommits: unchangedImport });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.calls, [
    'announceStart', 'prepare', 'runAgent', 'importCommits', 'hasOnlyClosedPullRequests', 'verify', 'isCancelled', 'push', 'openPullRequest', 'report', 'discard',
  ]);
});

test('今回の作業でコミットが増えていれば、閉じた PR しかなくても、PR を作る', async () => {
  const steps = fakeSteps({ hasOnlyClosedPullRequests: async () => true });
  await processIssue(request, steps, limits, running);
  assert.ok(!steps.calls.includes('hasOnlyClosedPullRequests'));
  assert.equal(steps.reported[0]?.kind === 'pullRequest' && steps.reported[0].change, 'created');
});

test('PR の確認の例外を、失敗として報告する', async () => {
  const steps = fakeSteps({
    importCommits: unchangedImport, hasOnlyClosedPullRequests: async () => { throw new Error('原因'); },
  });
  await processIssue(request, steps, limits, running);
  assert.deepEqual(steps.reported, [{ kind: 'failure', stage: 'PR の確認', reason: '原因' }]);
});

test('検証が不合格なら push しない', async () => {
  const steps = fakeSteps({ verify: async () => ({ kind: 'failed', command: 'npm test', timedOut: false, outputTail: '末尾' }) });
  await processIssue(request, steps, limits, running);
  assert.ok(!steps.calls.includes('push'));
  assert.match(failureReason(steps), /npm test[\s\S]*末尾/);
  assert.doesNotMatch(failureReason(steps), /15分/);
});

test('検証が時間切れなら、理由に書く', async () => {
  const steps = fakeSteps({ verify: async () => ({ kind: 'failed', command: 'npm test', timedOut: true, outputTail: '末尾' }) });
  await processIssue(request, steps, limits, running);
  assert.match(failureReason(steps), /15分[\s\S]*npm test[\s\S]*末尾/);
});

test('受け付けた要求があれば、時間切れでも結果として扱う', async () => {
  const steps = fakeSteps({ runAgent: async () => ({ accepted: submit, exitCode: 137, timedOut: true, cancelled: false }) });
  await processIssue(request, steps, limits, running);
  assert.equal(steps.reported[0]?.kind, 'pullRequest');
});

for (const [ending, pattern] of [
  [{ exitCode: 137, timedOut: true }, /60分/],
  [{ exitCode: 10, timedOut: false }, /5ドル/],
  [{ exitCode: 0, timedOut: false }, /報告せずに/],
  [{ exitCode: 1, timedOut: false }, /終了コード1/],
] as const) {
  test(`要求がなければ理由を付けて失敗とする: ${pattern}`, async () => {
    const steps = fakeSteps({ runAgent: async () => ({ accepted: undefined, cancelled: false, ...ending }) });
    await processIssue(request, steps, limits, running);
    assert.match(failureReason(steps), pattern);
  });
}

for (const [step, stage] of [
  ['announceStart', '準備'], ['prepare', '準備'], ['runAgent', '作業'], ['importCommits', '取り込み'],
  ['verify', '検証'], ['isCancelled', 'push'], ['push', 'push'], ['openPullRequest', 'PR の作成か更新'],
] as const) {
  test(`${step} の例外を、${stage}の失敗として報告する`, async () => {
    const steps = fakeSteps({ [step]: async () => { throw new Error('原因'); } });
    await processIssue(request, steps, limits, running);
    assert.deepEqual(steps.reported, [{ kind: 'failure', stage, reason: '原因' }]);
    assert.equal(steps.calls.at(-1), 'discard');
  });
}

test('Error でない例外も、理由にして報告する', async () => {
  const steps = fakeSteps({ push: async () => { throw '文字列の原因'; } });
  await processIssue(request, steps, limits, running);
  assert.equal(failureReason(steps), '文字列の原因');
});

test('報告の例外は、ログに残し、作業ディレクトリを捨ててから呼び出し元に伝える', async () => {
  const steps = fakeSteps({ report: async () => { throw new Error('報告できない'); } });
  await assert.rejects(processIssue(request, steps, limits, running), /報告できない/);
  assert.equal(steps.calls.at(-1), 'discard');
  assert.equal(logged.at(-1), '報告できませんでした: 報告できない');
});

test('報告と後片付けの両方が失敗したら、報告の例外を伝える', async () => {
  const printed = mock.method(console, 'error', () => {});
  const steps = fakeSteps({
    report: async () => { throw new Error('報告できない'); },
    discard: async () => { throw new Error('消せない'); },
  });
  await assert.rejects(processIssue(request, steps, limits, running), /報告できない/);
  assert.match(String(printed.mock.calls[0]?.arguments[0]), /消せない/);
  printed.mock.restore();
});

test('後片付けだけが失敗したら、その例外を伝える', async () => {
  const steps = fakeSteps({ discard: async () => { throw new Error('消せない'); } });
  await assert.rejects(processIssue(request, steps, limits, running), /消せない/);
});

for (const [step, stage] of [['runAgent', '作業'], ['verify', '検証']] as const) {
  test(`${stage}でコンテナを消せなければ、報告し、作業ディレクトリを残して例外を投げる`, async () => {
    const left = new ContainerNotRemovedError('コンテナ x を消せません');
    const steps = fakeSteps({ [step]: async () => { throw left; } });
    await assert.rejects(processIssue(request, steps, limits, running), (error) => error === left);
    assert.deepEqual(steps.reported, [{ kind: 'failure', stage, reason: left.message }]);
    assert.equal(steps.calls.at(-1), 'report');
  });
}

test('コンテナを消せず、報告もできなければ、報告の例外を伝え、作業ディレクトリは残す', async () => {
  const steps = fakeSteps({
    runAgent: async () => { throw new ContainerNotRemovedError('コンテナ x を消せません'); },
    report: async () => { throw new Error('報告できない'); },
  });
  await assert.rejects(processIssue(request, steps, limits, running), /報告できない/);
  assert.ok(!steps.calls.includes('discard'));
});

for (const [name, step, act] of [
  ['成功しても', 'runAgent', async () => ({ accepted: submit, exitCode: 0, timedOut: false, cancelled: false })],
  ['失敗しても', 'push', async () => { throw new Error('止められた'); }],
  ['要求が出ないまま終わっても', 'runAgent', async () => ({ accepted: undefined, exitCode: 137, timedOut: false, cancelled: false })],
] as const) {
  test(`止める合図を受けた段階が${name}、先に進まず、途中で止まったことを報告して後片付けをする`, async () => {
    const stopping = new AbortController();
    const steps = fakeSteps({
      [step]: async () => {
        stopping.abort();
        return act();
      },
    });
    await processIssue(request, steps, limits, stopping.signal);
    assert.deepEqual(steps.reported, [{ kind: 'interrupted' }]);
    assert.deepEqual(steps.calls.slice(-3), [step, 'report', 'discard']);
  });
}

test('止める合図を受けても、結果が出ていれば、その結果を報告する', async () => {
  const stopping = new AbortController();
  const steps = fakeSteps({
    openPullRequest: async () => {
      stopping.abort();
      return { url: 'url', change: 'created' };
    },
  });
  await processIssue(request, steps, limits, stopping.signal);
  assert.deepEqual(steps.reported, [{ kind: 'pullRequest', url: 'url', change: 'created', report: '報告' }]);
});
