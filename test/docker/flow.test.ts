import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { hash } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { buildBaseImage } from '../../src/daemon/images.ts';
import { INTERRUPTED_COMMENT, NO_REQUESTER_COMMENT } from '../../src/daemon/messages.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { comment, requester } from '../support/fixtures.ts';
import { LLM_KEY, runOnce, setUp, type Scenario } from '../support/flow.ts';
import { git } from '../support/git.ts';

const execFileAsync = promisify(execFile);

async function assertNoPullRequest(scenario: Scenario): Promise<void> {
  assert.equal(await scenario.branches(), 'main\nstaging');
  assert.deepEqual(scenario.pullRequestPosts(), []);
}

describe('依頼の検知から報告まで', { concurrency: true, timeout: 600_000 }, () => {
  before(buildBaseImage);

  test('作業して submit すると、ブランチが push され、PR ができて担当者が依頼者に戻る', async (t) => {
    const scenario = await setUp(t, {
      verify: 'test -f seen.json && test -s work.txt && echo "verified-$(git rev-parse HEAD)"',
    });
    const target = scenario.assignedIssue('submit', { attachments: [{ id: 1, name: 'hours.txt' }] });
    scenario.backlog.attachments.set(1, Buffer.from('9時から18時'));

    const reported = await runOnce(scenario, target);

    const branch = `feature/${target.issueKey}`;
    assert.equal(await scenario.branches(), `${branch}\nmain\nstaging`, reported);
    const posts = scenario.pullRequestPosts();
    assert.equal(posts.length, 1);
    const { summary, description, base, assigneeId, issueId } = posts[0]!.body;
    assert.deepEqual(
      { base, branch: posts[0]!.body.branch, assigneeId, issueId },
      { base: 'staging', branch, assigneeId: String(requester.id), issueId: String(target.id) },
    );
    assert.equal(summary, '件名 ***');
    assert.match(description!, /^説明 \*\*\*\n/);
    const url = `${scenario.backlog.url}/git/PROJ/website/pullRequests/${scenario.backlog.pullRequests[0]!.number}`;
    assert.ok(reported === `PR を作成しました。\n${url}\n\n作業しました。***\n\n## 確認してほしいこと\n- 確認 ***`, reported);

    const show = (...args: string[]) => git(scenario.remote, ...args);
    const seen = JSON.parse(await show('show', `${branch}:seen.json`));
    assert.deepEqual(seen.attachments, [{ name: '1-hours.txt', content: '9時から18時' }]);
    assert.equal(seen.llmKeyHash, hash('sha256', LLM_KEY));
    assert.equal(seen.utcOffsetMinutes, new Date().getTimezoneOffset());
    assert.ok(!('BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY' in seen.env));
    assert.ok(!Object.values(seen.env).includes(FakeBacklog.API_KEY));
    const ai = `${scenario.ai.name} <${scenario.ai.mailAddress}>`;
    assert.equal(await show('log', '-1', '--format=%an <%ae>, %cn <%ce>', branch), `${ai}, ${ai}`);

    const logs = await scenario.logs();
    assert.match(logs, new RegExp(`^verified-${await show('rev-parse', branch)}$`, 'm'));
    assert.equal(logs.match(/^キーは \*\*\*$/gm)?.length, 2, logs);
  });

  test('開いている PR がある課題で再び submit すると、PR を増やさずにブランチを進める', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('submit');
    const branch = `feature/${target.issueKey}`;
    scenario.startDaemon();
    await scenario.finished(target);
    assert.equal(scenario.pullRequestPosts().length, 1, await scenario.context());
    const first = await git(scenario.remote, 'rev-parse', branch);

    scenario.backlog.comments.push(comment({
      createdUser: requester,
      changeLog: [{ field: 'assigner', newValue: scenario.ai.name, originalValue: requester.name }],
    }));
    target.assignee = scenario.ai;
    await scenario.finished(target, 2);
    await scenario.assertNothingLeft();

    const second = await git(scenario.remote, 'rev-parse', branch);
    assert.notEqual(second, first);
    await git(scenario.remote, 'merge-base', '--is-ancestor', first, second);
    assert.equal(scenario.pullRequestPosts().length, 1);
    assert.equal(scenario.backlog.pullRequests.length, 1);
    assert.equal(scenario.reports().length, 2);
    assert.match(scenario.reports()[1]!.comment!, /^PR を更新しました。\n/);
    assert.equal(scenario.reports()[1]!.assigneeId, String(requester.id));
  });

  test('開いている PR がある課題でコミットせずに submit すると、PR が変わっていないことを報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('submit');
    const branch = `feature/${target.issueKey}`;
    scenario.startDaemon();
    await scenario.finished(target);
    assert.equal(scenario.pullRequestPosts().length, 1, await scenario.context());
    const first = await git(scenario.remote, 'rev-parse', branch);

    target.description = '筋書き: noCommit';
    target.assignee = scenario.ai;
    await scenario.finished(target, 2);
    await scenario.assertNothingLeft();

    assert.equal(await git(scenario.remote, 'rev-parse', branch), first);
    assert.equal(scenario.pullRequestPosts().length, 1);
    const url = `${scenario.backlog.url}/git/PROJ/website/pullRequests/${scenario.backlog.pullRequests[0]!.number}`;
    assert.equal(
      scenario.reports()[1]!.comment,
      `今回の作業で変更したファイルはありません。\n${url}\n\n作業しました。`,
    );
    assert.equal(scenario.reports()[1]!.assigneeId, String(requester.id));
  });

  test('閉じた PR しかない課題でコミットせずに submit すると、PR を増やさず、変更がなかったことを報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('submit');
    const branch = `feature/${target.issueKey}`;
    scenario.startDaemon();
    await scenario.finished(target);
    assert.equal(scenario.pullRequestPosts().length, 1, await scenario.context());
    const first = await git(scenario.remote, 'rev-parse', branch);

    scenario.backlog.pullRequests[0]!.status = { id: 2, name: 'Closed' };
    target.description = '筋書き: noCommit';
    target.assignee = scenario.ai;
    await scenario.finished(target, 2);
    await scenario.assertNothingLeft();

    assert.equal(await git(scenario.remote, 'rev-parse', branch), first);
    assert.equal(scenario.pullRequestPosts().length, 1);
    assert.equal(
      scenario.reports()[1]!.comment,
      '今回の作業で変更したファイルはありません。\n\n作業しました。',
    );
    assert.equal(scenario.reports()[1]!.assigneeId, String(requester.id));
  });

  test('LLM の API キーを含むコミットがあれば、あとで消していても push せず、値を出さずに報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('commitKey'));

    assert.match(reported, /^作業を完了できませんでした。\nコミットに LLM の API キーが含まれていたため、変更を反映しませんでした。\n/);
    assert.match(await scenario.logs(), /取り込みで失敗しました\nコミットに LLM の API キーが含まれていた/);
    await assertNoPullRequest(scenario);
  });

  test('着手を伝えずに ask すると、課題を処理中にせず、ブランチも PR も作らずに、質問を報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('ask');

    const reported = await runOnce(scenario, target, { starts: false });

    assert.equal(target.status.id, 1);

    assert.match(reported, /^祝日も同じですか。$/);
    await assertNoPullRequest(scenario);
  });

  test('着手したあとに ask すると、課題は処理中のまま、変更を push せずに質問を報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('askAfterStart');

    const reported = await runOnce(scenario, target);

    assert.equal(target.status.id, 2);
    assert.match(reported, /^画像も差し替えますか。$/);
    await assertNoPullRequest(scenario);
  });

  test('着手を伝えずに submit すると断り、着手を伝えてから出し直すと、PR ができる', async (t) => {
    const scenario = await setUp(t);

    await runOnce(scenario, scenario.assignedIssue('submitBeforeStart'));

    assert.equal(scenario.pullRequestPosts().length, 1, await scenario.context());
  });

  test('コミットせずに submit すると、PR を作らず、変更がなかったことを報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('noCommit'));

    assert.match(reported, /^今回の作業で変更したファイルはありません。\n\n/);
    await assertNoPullRequest(scenario);
  });

  test('title のない要求のあとに正しく submit すると、PR ができる', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('invalidThenSubmit'));

    assert.match(reported, /^PR を作成しました。/, await scenario.context());
    assert.equal(scenario.pullRequestPosts().length, 1);
    assert.equal(scenario.pullRequestPosts()[0]!.body.summary, '件名');
  });

  test('コミットし忘れた変更があると submit を断り、コミットしてから出し直すと、その変更も PR に入る', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('forgetCommitThenSubmit');

    const reported = await runOnce(scenario, target);

    assert.match(reported, /^PR を作成しました。/, await scenario.context());
    const files = await git(scenario.remote, '-c', 'core.quotePath=false', 'ls-tree', '--name-only', `feature/${target.issueKey}`);
    assert.ok(files.split('\n').includes('忘れた変更.txt'), files);
  });

  test('submit を受け付けたら作業を止め、そのあとのコミットを PR に入れない', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('commitAfterSubmit');

    const reported = await runOnce(scenario, target);

    assert.match(reported, /^PR を作成しました。/, await scenario.context());
    assert.equal(scenario.pullRequestPosts().length, 1);
    const count = await git(scenario.remote, 'rev-list', '--count', `main..feature/${target.issueKey}`);
    assert.equal(count, '1');
  });

  test('検証に落ちると、push せず、出力の末尾を報告する', async (t) => {
    const scenario = await setUp(t, { verify: 'echo "tail-$((40 + 2))"; exit 1' });

    const reported = await runOnce(scenario, scenario.assignedIssue('submit'));

    assert.match(reported, /^作業を完了できませんでした。\n自動検証（.*）に合格しませんでした。\n\n```\n[\s\S]*tail-42\n```\n/);
    await assertNoPullRequest(scenario);
  });

  test('作業が時間の上限を超えると、コンテナを止めて失敗を報告する', async (t) => {
    const scenario = await setUp(t, { workMinutes: 0.05 });

    const reported = await runOnce(scenario, scenario.assignedIssue('endless'));

    assert.match(reported, /^作業を完了できませんでした。\n作業時間が上限の0\.05分を超えたため止めました。\n/);
    await assertNoPullRequest(scenario);
  });

  test('利用料の上限に達すると、そのことを報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('budget'), { starts: false });

    assert.match(reported, /^作業を完了できませんでした。\nLLM の利用料が上限の5ドルに達したため止めました。\n/);
    await assertNoPullRequest(scenario);
  });

  test('依頼者がエージェント用アカウント自身なら、コンテナを動かさずに担当者を外す', async (t) => {
    const scenario = await setUp(t);
    scenario.assignedIssue('submit', { createdUser: scenario.ai });
    const since = new Date().toISOString();

    scenario.startDaemon();
    await scenario.until('担当者を外す', () => scenario.backlog.updates.length > 0);
    await scenario.assertNothingLeft();

    assert.deepEqual(
      scenario.backlog.updates.map(({ comment, assigneeId }) => ({ comment, assigneeId })),
      [{ comment: NO_REQUESTER_COMMENT, assigneeId: '' }],
    );
    const { stdout } = await execFileAsync('docker', [
      'events', '--since', since, '--until', new Date().toISOString(),
      '--filter', `label=${scenario.label}`, '--filter', 'event=create',
    ]);
    assert.equal(stdout, '');
    assert.deepEqual(await scenario.logNames(), []);
    await assertNoPullRequest(scenario);
  });

  test('報告が500で失敗すると止まり、次に起動すると、同じ課題を作業せずに報告して、次の依頼を処理する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('ask');
    scenario.backlog.failNext(500, undefined, { method: 'PATCH', path: /\/issues\/[^/]+$/, field: 'assigneeId' });

    scenario.startDaemon();
    assert.equal(await scenario.exit(), 1, await scenario.context());
    await scenario.assertNothingLeft();

    assert.match(scenario.output(), /PATCH \/api\/v2\/issues\/\S+ が 500 を返しました/);
    assert.equal(scenario.output().split(`${target.issueKey} の作業を開始します`).length - 1, 1);
    assert.equal((await scenario.logNames()).length, 1);
    assert.equal(scenario.backlog.requests.filter((request) => request.method === 'PATCH').length, 1);
    assert.equal(target.assignee?.id, scenario.ai.id);

    scenario.startDaemon();
    await scenario.until('報告する', () => scenario.reports().length > 0);
    assert.equal(scenario.reports()[0]!.comment, INTERRUPTED_COMMENT);
    assert.equal(target.assignee?.id, requester.id);

    const next = scenario.assignedIssue('ask');
    await scenario.finished(next);
    assert.match(scenario.reports()[1]!.comment!, /^祝日も同じですか。$/);
    assert.equal(scenario.output().split(`${target.issueKey} の作業を開始します`).length - 1, 1);
    await scenario.assertNothingLeft();
  });

  test('作業中に担当者を変えると、コンテナを消し、担当者を変えずに、止めたことを報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('endless');
    const alice = { id: 30, name: 'alice' };
    scenario.startDaemon();
    await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));

    target.assignee = alice;
    await scenario.finished(target);

    await scenario.assertNothingLeft();
    assert.deepEqual(scenario.backlog.updates.map(({ assigneeId }) => assigneeId), [undefined, undefined]);
    assert.match(scenario.backlog.updates[1]!.comment!, /^担当者が変わったか課題が完了したため、作業を止めました。\n/);
    assert.deepEqual(target.assignee, alice);
    await assertNoPullRequest(scenario);
  });

  test('作業中に強制終了したあとに起動すると、作業せずに報告し、担当者が依頼者に戻る', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('endless');
    scenario.startDaemon();
    await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));
    await scenario.crash();

    scenario.startDaemon();
    await scenario.until('待ち始める', () => scenario.output().split('依頼の受け付けを開始しました').length > 2);

    assert.deepEqual(scenario.reports().map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
    assert.equal(target.assignee?.id, requester.id);
    assert.equal((await scenario.logNames()).length, 1);
    await scenario.assertNothingLeft();
  });

  test('作業中に SIGTERM で止めると、コンテナを消し、途中で止まったことを報告してから終わる', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('endless');
    scenario.startDaemon();
    await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));
    assert.notEqual(await scenario.listContainers(), '');

    scenario.stopDaemon();

    assert.equal(await scenario.exit(), 0, await scenario.context());
    assert.deepEqual(scenario.reports().map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
    assert.equal(target.assignee?.id, requester.id);
    await scenario.assertNothingLeft();
  });
});
