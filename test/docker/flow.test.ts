import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { hash, randomInt } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { before, describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Issue } from '../../src/daemon/backlog.ts';
import { buildBaseImage } from '../../src/daemon/images.ts';
import { INTERRUPTED_COMMENT, NO_REQUESTER_COMMENT } from '../../src/daemon/messages.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, comment, issue } from '../support/fixtures.ts';
import { git } from '../support/git.ts';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const daemonScript = fileURLToPath(new URL('../support/daemon.ts', import.meta.url));
const dockerfile = join(root, 'test/docker/fake-agent/Dockerfile');
const LLM_KEY = 'sk-test-flow-0123456789';
const WAIT_MS = 120_000;
const requester = { id: 20, name: '依頼者' };

const namesIn = (directory: string) => readdir(directory).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return [];
});

async function setUp(t: TestContext, { verify = 'none', workMinutes = 60 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'flow-'));
  const seed = join(directory, 'seed');
  const remote = join(directory, 'remote.git');
  const dataDir = join(directory, 'data');
  await git(directory, 'init', '--quiet', '--initial-branch=main', seed);
  await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  await git(seed, 'branch', 'staging');
  await git(directory, 'clone', '--quiet', '--bare', seed, remote);

  const backlog = await FakeBacklog.start();
  const ai = { ...AI, id: randomInt(2 ** 40, 2 ** 47) };
  const label = `backlog-agent-runner=${ai.id}`;
  backlog.ai = ai;
  backlog.users = [ai, requester];
  backlog.sshUrl = remote;

  await writeFile(join(directory, 'config.yaml'), JSON.stringify({
    backlog: { host: 'example.backlog.jp' },
    dataDir,
    pollSeconds: 0.2,
    limits: { workMinutes, verifyMinutes: 5, usd: 5 },
    projects: { PROJ: { repository: 'website', baseBranch: 'main', targetBranch: 'staging', dockerfile, verify } },
  }));

  const listContainers = async () =>
    (await execFileAsync('docker', ['ps', '--all', '--quiet', '--filter', `label=${label}`])).stdout.trim();
  const logNames = () => namesIn(join(dataDir, 'logs'));
  const logs = async () => (await Promise.all(
    (await logNames()).map((name) => readFile(join(dataDir, 'logs', name), 'utf8')))).join('\n');

  let output = '';
  let daemon: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown> = Promise.resolve();
  const running = () => daemon !== undefined && daemon.exitCode === null && daemon.signalCode === null;

  const context = async () => `\n--- 常駐プロセスの出力\n${output}\n--- ログ\n${await logs()}`;

  async function until(description: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await condition())) {
      if (!running()) assert.fail(`常駐プロセスが終わりました: ${description}${await context()}`);
      if (Date.now() > deadline) assert.fail(`待っても条件を満たしません: ${description}${await context()}`);
      await sleep(100);
    }
  }

  async function exit(): Promise<number | null> {
    const timer = setTimeout(() => daemon?.kill('SIGKILL'), WAIT_MS);
    await closed;
    clearTimeout(timer);
    assert.notEqual(daemon?.signalCode, 'SIGKILL', `常駐プロセスが終わりません${await context()}`);
    return daemon!.exitCode;
  }

  t.after(async () => {
    const cleanups = [
      async () => {
        if (!running()) return;
        daemon!.kill('SIGTERM');
        await exit();
      },
      async () => {
        const left = await listContainers();
        if (left) await execFileAsync('docker', ['rm', '--force', ...left.split('\n')]);
      },
      () => backlog.close(),
      () => removeTree(directory),
    ];
    const failures: unknown[] = [];
    for (const cleanup of cleanups) await cleanup().catch((error: unknown) => failures.push(error));
    if (failures.length > 0) throw new AggregateError(failures, `後片付けに失敗しました: ${failures.join('\n')}`);
  });

  return {
    backlog, ai, label, remote, dataDir, until, exit, logs, logNames, listContainers, context,
    output: () => output,
    stopDaemon: () => daemon!.kill('SIGTERM'),
    async crash(): Promise<void> {
      daemon!.kill('SIGKILL');
      await closed;
    },

    assignedIssue(scenario: string, overrides: Partial<Issue> = {}): Issue {
      const created = issue({
        description: `筋書き: ${scenario}`, assignee: ai, createdUser: requester, ...overrides,
      });
      backlog.issues = [created];
      return created;
    },

    startDaemon(): void {
      const docker = Object.entries(process.env).filter(([key]) => key.startsWith('DOCKER_'));
      daemon = spawn(process.execPath, [daemonScript, directory, backlog.url], {
        env: {
          ...Object.fromEntries(docker), PATH: process.env.PATH, HOME: process.env.HOME,
          BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY: FakeBacklog.API_KEY, BACKLOG_AGENT_RUNNER_LLM_API_KEY: LLM_KEY,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      closed = once(daemon, 'close');
      for (const stream of [daemon.stdout!, daemon.stderr!]) {
        stream.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      }
    },

    async finished(target: Issue, times = 1): Promise<void> {
      await until(`${target.issueKey} の作業が${times}回終わる`,
        () => output.split(`${target.issueKey} の作業を終えました`).length > times);
    },

    async assertNothingLeft(): Promise<void> {
      assert.equal(await listContainers(), '', 'コンテナが残っています');
      assert.deepEqual(await namesIn(join(dataDir, 'work')), [], '作業ディレクトリが残っています');
      const written = [await logs(), ...backlog.updates.map((update) => update.comment)].join('\n');
      assert.ok(!written.includes(FakeBacklog.API_KEY), 'Backlog の API キーが残っています');
      assert.ok(!written.includes(LLM_KEY), 'LLM の API キーが残っています');
    },

    branches: () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'),
    pullRequestPosts: () => backlog.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/pullRequests')),
  };
}

type Scenario = Awaited<ReturnType<typeof setUp>>;

async function runOnce(scenario: Scenario, target: Issue): Promise<string> {
  scenario.startDaemon();
  await scenario.finished(target);
  await scenario.assertNothingLeft();
  assert.equal(scenario.backlog.updates.length, 1, await scenario.context());
  assert.equal(scenario.backlog.updates[0]!.assigneeId, String(requester.id));
  return scenario.backlog.updates[0]!.comment!;
}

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
    assert.ok(reported.startsWith(`PR を作りました。\n${url}\n\n作業しました。***`), reported);

    const show = (...args: string[]) => git(scenario.remote, ...args);
    const seen = JSON.parse(await show('show', `${branch}:seen.json`));
    assert.deepEqual(seen.attachments, [{ name: '1-hours.txt', content: '9時から18時' }]);
    assert.equal(seen.llmKeyHash, hash('sha256', LLM_KEY));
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
    assert.equal(scenario.backlog.updates.length, 2);
    assert.match(scenario.backlog.updates[1]!.comment!, /^PR を更新しました。\n/);
    assert.equal(scenario.backlog.updates[1]!.assigneeId, String(requester.id));
  });

  test('開いている PR がある課題でコミットせずに submit すると、PR が変わっていないことを報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('submit');
    const branch = `feature/${target.issueKey}`;
    scenario.startDaemon();
    await scenario.finished(target);
    const first = await git(scenario.remote, 'rev-parse', branch);

    target.description = '筋書き: noCommit';
    target.assignee = scenario.ai;
    await scenario.finished(target, 2);
    await scenario.assertNothingLeft();

    assert.equal(await git(scenario.remote, 'rev-parse', branch), first);
    assert.equal(scenario.pullRequestPosts().length, 1);
    const url = `${scenario.backlog.url}/git/PROJ/website/pullRequests/${scenario.backlog.pullRequests[0]!.number}`;
    assert.equal(
      scenario.backlog.updates[1]!.comment,
      `今回は新しいコミットがないので、PR は変わっていません。\n${url}\n\n作業しました。\n\nこのプロジェクトには検証の設定がないので、検証していません。`,
    );
    assert.equal(scenario.backlog.updates[1]!.assigneeId, String(requester.id));
  });

  test('閉じた PR しかない課題でコミットせずに submit すると、PR を増やさず、前の PR が閉じていることを報告する', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('submit');
    const branch = `feature/${target.issueKey}`;
    scenario.startDaemon();
    await scenario.finished(target);
    const first = await git(scenario.remote, 'rev-parse', branch);

    scenario.backlog.pullRequests[0]!.status = { id: 2, name: 'Closed' };
    target.description = '筋書き: noCommit';
    target.assignee = scenario.ai;
    await scenario.finished(target, 2);
    await scenario.assertNothingLeft();

    assert.equal(await git(scenario.remote, 'rev-parse', branch), first);
    assert.equal(scenario.pullRequestPosts().length, 1);
    assert.equal(
      scenario.backlog.updates[1]!.comment,
      '今回は新しいコミットがなく、前の PR は閉じたかマージ済みなので、PR は作っていません。\n\n作業しました。',
    );
    assert.equal(scenario.backlog.updates[1]!.assigneeId, String(requester.id));
  });

  test('LLM の API キーを含むコミットがあれば、あとで消していても push せず、値を出さずに報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('commitKey'));

    assert.match(reported, /^取り込みで失敗した[\s\S]*API キーが含まれているので、push しませんでした。/);
    assert.match(await scenario.logs(), /取り込みで失敗しました\nコミットに LLM の API キーが含まれている/);
    await assertNoPullRequest(scenario);
  });

  test('ask すると、ブランチも PR も作らず、質問を報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('ask'));

    assert.match(reported, /^確認したいことがあります。[\s\S]*祝日も同じですか。$/);
    await assertNoPullRequest(scenario);
  });

  test('コミットせずに submit すると、PR を作らず、変更がなかったことを報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('noCommit'));

    assert.match(reported, /^コミットされた変更がなかったので、PR は作っていません。/);
    await assertNoPullRequest(scenario);
  });

  test('title のない要求のあとに正しく submit すると、PR ができる', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('invalidThenSubmit'));

    assert.match(reported, /^PR を作りました。/, await scenario.context());
    assert.equal(scenario.pullRequestPosts().length, 1);
    assert.equal(scenario.pullRequestPosts()[0]!.body.summary, '件名');
  });

  test('submit を受け付けたら作業を止め、そのあとのコミットを PR に入れない', async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('commitAfterSubmit');

    const reported = await runOnce(scenario, target);

    assert.match(reported, /^PR を作りました。/, await scenario.context());
    assert.equal(scenario.pullRequestPosts().length, 1);
    const count = await git(scenario.remote, 'rev-list', '--count', `main..feature/${target.issueKey}`);
    assert.equal(count, '1');
  });

  test('検証に落ちると、push せず、出力の末尾を報告する', async (t) => {
    const scenario = await setUp(t, { verify: 'echo "tail-$((40 + 2))"; exit 1' });

    const reported = await runOnce(scenario, scenario.assignedIssue('submit'));

    assert.match(reported, /^検証で失敗した[\s\S]*出力の末尾:\n[\s\S]*tail-42/);
    await assertNoPullRequest(scenario);
  });

  test('作業が時間の上限を超えると、コンテナを止めて失敗を報告する', async (t) => {
    const scenario = await setUp(t, { workMinutes: 0.05 });

    const reported = await runOnce(scenario, scenario.assignedIssue('endless'));

    assert.match(reported, /^作業で失敗した[\s\S]*上限の0\.05分を超えた/);
    await assertNoPullRequest(scenario);
  });

  test('利用料の上限に達すると、そのことを報告する', async (t) => {
    const scenario = await setUp(t);

    const reported = await runOnce(scenario, scenario.assignedIssue('budget'));

    assert.match(reported, /^作業で失敗した[\s\S]*利用料が上限の5ドルに達しました。/);
    await assertNoPullRequest(scenario);
  });

  test('依頼者が AI アカウント自身なら、コンテナを動かさずに担当者を外す', async (t) => {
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
    scenario.backlog.failNext(500, undefined, { method: 'PATCH', path: /\/issues\/[^/]+$/ });

    scenario.startDaemon();
    assert.equal(await scenario.exit(), 1, await scenario.context());
    await scenario.assertNothingLeft();

    assert.match(scenario.output(), /PATCH \/api\/v2\/issues\/\S+ が 500 を返しました/);
    assert.equal(scenario.output().split(`${target.issueKey} の作業を始めます`).length - 1, 1);
    assert.equal((await scenario.logNames()).length, 1);
    assert.equal(scenario.backlog.requests.filter((request) => request.method === 'PATCH').length, 1);
    assert.equal(target.assignee?.id, scenario.ai.id);

    scenario.startDaemon();
    await scenario.until('報告する', () => scenario.backlog.updates.length > 0);
    assert.equal(scenario.backlog.updates[0]!.comment, INTERRUPTED_COMMENT);
    assert.equal(target.assignee?.id, requester.id);

    const next = scenario.assignedIssue('ask');
    await scenario.finished(next);
    assert.match(scenario.backlog.updates[1]!.comment!, /^確認したいことがあります。/);
    assert.equal(scenario.output().split(`${target.issueKey} の作業を始めます`).length - 1, 1);
    await scenario.assertNothingLeft();
  });

  for (const [name, stop] of [
    ['強制終了した', (scenario: Scenario) => scenario.crash()],
    ['合図で止めた', async (scenario: Scenario) => {
      scenario.stopDaemon();
      assert.equal(await scenario.exit(), 0, await scenario.context());
    }],
  ] as const) {
    test(`作業中に${name}あとに起動すると、作業せずに報告し、担当者が依頼者に戻る`, async (t) => {
      const scenario = await setUp(t);
      const target = scenario.assignedIssue('endless');
      scenario.startDaemon();
      await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));
      await stop(scenario);

      scenario.startDaemon();
      await scenario.until('待ち始める', () => scenario.output().split('依頼を待ちます').length > 2);

      assert.deepEqual(scenario.backlog.updates.map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
      assert.equal(target.assignee?.id, requester.id);
      assert.equal((await scenario.logNames()).length, 1);
      await scenario.assertNothingLeft();
    });
  }

  test('作業中に SIGTERM で止めると、コンテナを消し、課題を変えずに終わる', async (t) => {
    const scenario = await setUp(t);
    scenario.assignedIssue('endless');
    scenario.startDaemon();
    await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));
    assert.notEqual(await scenario.listContainers(), '');

    scenario.stopDaemon();

    assert.equal(await scenario.exit(), 0, await scenario.context());
    assert.equal(await scenario.listContainers(), '');
    assert.deepEqual(scenario.backlog.updates, []);
    assert.ok(!(await scenario.logs()).includes(FakeBacklog.API_KEY));
  });
});
