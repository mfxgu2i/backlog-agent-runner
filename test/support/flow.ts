import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomInt } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Issue } from '../../src/daemon/backlog.ts';
import { START_COMMENT } from '../../src/daemon/messages.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { FakeBacklog } from './fake-backlog.ts';
import { AI, issue, requester } from './fixtures.ts';
import { createRemote, git } from './git.ts';

const execFileAsync = promisify(execFile);
const sourceDaemonScript = fileURLToPath(new URL('./daemon.ts', import.meta.url));
const dockerfile = fileURLToPath(new URL('../docker/fake-agent/Dockerfile', import.meta.url));
const WAIT_MS = 120_000;

export const LLM_KEY = 'sk-test-flow-0123456789';

const namesIn = (directory: string) => readdir(directory).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return [];
});

export async function setUp(
  t: TestContext, { verify = 'none', workMinutes = 60, daemonScript = sourceDaemonScript, projectSearch = true, allowedHosts = [] as string[] } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'flow-'));
  const remote = await createRemote(directory, 'staging');
  const dataDir = join(directory, 'data');

  const backlog = await FakeBacklog.start();
  const ai = { ...AI, id: randomInt(2 ** 40, 2 ** 47) };
  const label = `backlog-agent-runner=${ai.id}`;
  backlog.ai = ai;
  backlog.users = [ai, requester];
  backlog.sshUrl = remote;

  await writeFile(join(directory, 'config.yaml'), JSON.stringify({
    backlog: { host: 'example.backlog.jp' },
    dataDir,
    pollSeconds: 60,
    limits: { workMinutes, verifyMinutes: 5, usd: 5 },
    projects: { PROJ: { repository: 'website', baseBranch: 'main', targetBranch: 'staging', dockerfile, verify, projectSearch, allowedHosts } },
  }));

  const listContainers = async () =>
    (await execFileAsync('docker', ['ps', '--all', '--quiet', '--filter', `label=${label}`])).stdout.trim();
  const listNetworks = async () =>
    (await execFileAsync('docker', ['network', 'ls', '--quiet', '--filter', `label=${label}`])).stdout.trim();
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
      async () => {
        const left = await listNetworks();
        if (left) await execFileAsync('docker', ['network', 'rm', ...left.split('\n')]);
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
        () => output.split(`${target.issueKey} の作業が終了しました`).length > times);
    },

    async assertNothingLeft(): Promise<void> {
      assert.equal(await listContainers(), '', 'コンテナが残っています');
      assert.equal(await listNetworks(), '', 'ネットワークが残っています');
      assert.deepEqual(await namesIn(join(dataDir, 'work')), [], '作業ディレクトリが残っています');
      const written = [await logs(), ...backlog.updates.map((update) => update.comment)].join('\n');
      assert.ok(!written.includes(FakeBacklog.API_KEY), 'Backlog の API キーが残っています');
      assert.ok(!written.includes(LLM_KEY), 'LLM の API キーが残っています');
    },

    branches: () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'),
    reports: () => backlog.updates.filter((update) => update.assigneeId !== undefined),
    pullRequestPosts: () => backlog.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/pullRequests')),
  };
}

export type Scenario = Awaited<ReturnType<typeof setUp>>;

export async function runOnce(scenario: Scenario, target: Issue, { starts = true } = {}): Promise<string> {
  scenario.startDaemon();
  await scenario.finished(target);
  await scenario.assertNothingLeft();
  const [reported, ...rest] = starts ? scenario.backlog.updates.slice(1) : scenario.backlog.updates;
  if (starts) assert.deepEqual(scenario.backlog.updates[0], { comment: START_COMMENT, statusId: '2' }, await scenario.context());
  assert.equal(reported?.assigneeId, String(requester.id));
  assert.deepEqual(rest, []);
  return reported.comment!;
}
