import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BacklogClient } from '../../src/daemon/backlog.ts';
import type { Config } from '../../src/daemon/config.ts';
import { Git } from '../../src/daemon/git.ts';
import { lateCommentsNotice, START_COMMENT } from '../../src/daemon/messages.ts';
import type { IssueRequest, Steps } from '../../src/daemon/process-issue.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { createSteps } from '../../src/daemon/steps.ts';
import type { SubmitRequest } from '../../src/shared/exchange.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, comment, issue, issueRequest, pullRequest, pullRequestComment, requester } from '../support/fixtures.ts';
import { commitFile, createRemote, git } from '../support/git.ts';

const KEY = 'sk-test-0123456789';
const submitted = { title: `件名 ${KEY}`, description: `説明 ${KEY}`, report: '報告', openItems: [] };

const fakeDocker = (behavior: string) => `#!${process.execPath}
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const [command, ...args] = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify([command, ...args]) + '\\n');
if (['network', 'exec', 'logs'].includes(command)) process.exit();
const container = command === 'create' ? args[args.indexOf('--name') + 1] : args.at(-1);
const state = (name) => __dirname + '/' + container.split('-')[2] + (container.endsWith('-proxy') ? '-proxy-' : '-') + name;
const removed = __dirname + '/removed-' + container;
if (command === 'create') fs.writeFileSync(state('created.json'), JSON.stringify({ args, env: process.env }));
if (command === 'inspect') console.log(JSON.stringify({ Status: 'exited', ExitCode: Number(fs.readFileSync(state('exit-code'))), Error: '' }));
if (command === 'rm') fs.writeFileSync(removed, '');
if (command === 'rm' && fs.existsSync(state('pid'))) {
  process.kill(Number(fs.readFileSync(state('pid'), 'utf8')), 'SIGKILL');
  fs.rmSync(state('pid'));
}
if (command === 'start' && args[0] === '--attach') {
  fs.writeFileSync(state('pid'), String(process.pid));
  if (fs.existsSync(removed)) process.exit();
  process.on('exit', (code) => {
    fs.rmSync(state('pid'));
    fs.writeFileSync(state('exit-code'), String(code));
  });
  const { args, env } = JSON.parse(fs.readFileSync(state('created.json'), 'utf8'));
  const mounts = Object.fromEntries(args.filter((each) => each.startsWith('type=bind,')).map((each) => {
    const fields = Object.fromEntries(each.split(',').map((field) => field.split('=')));
    return [fields.target, fields.source];
  }));
  if (mounts['/out']) {
    const script = args.at(-1).replaceAll('/src/repo', mounts['/src/repo']).replaceAll('/out/', mounts['/out'] + '/');
    execFileSync('sh', ['-c', script], { env, stdio: 'inherit' });
    process.exit(0);
  }
  const request = (body, name = '11111111-1111-4111-8111-111111111111.json') => {
    fs.writeFileSync(mounts['/work/requests'] + '/' + name, JSON.stringify(body));
    return mounts['/work/responses'] + '/' + name;
  };
  const responded = async (response) => {
    while (!fs.existsSync(response)) await sleep(20);
  };
  const start = () => responded(request({ tool: 'start', arguments: {} }, '00000000-0000-4000-8000-000000000000.json'));
  ${behavior}
}
`;

const working = `
  const repo = mounts['/work/repo'];
  fs.writeFileSync(repo + '/added.txt', 'added');
  const git = (...rest) => execFileSync('git', ['-C', repo, ...rest], {
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('add', 'added.txt');
  git('commit', '--quiet', '-m', 'agent');
  start().then(() => request(${JSON.stringify({ tool: 'submit', arguments: submitted })}));
  setInterval(() => {}, 1000);
`;

const useDocker = (behavior: string) => writeFile(join(binDir, 'docker'), fakeDocker(behavior), { mode: 0o755 });

let root: string;
let remote: string;
let dataDir: string;
let binDir: string;
let backlog: FakeBacklog;
let config: Config;
let steps: Steps;
let request: IssueRequest;
const originalPath = process.env.PATH;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steps-'));
  remote = await createRemote(root, 'staging');
  dataDir = join(root, 'data');
  binDir = join(root, 'bin');
  for (const each of [binDir, join(dataDir, 'work'), join(dataDir, 'logs')]) await mkdir(each, { recursive: true });
  await useDocker(working);
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;

  backlog = await FakeBacklog.start();
  backlog.sshUrl = remote;
  backlog.attachments.set(7, new TextEncoder().encode('添付の中身'));
  const target = issue({ id: 1, issueKey: 'PROJ-1', attachments: [{ id: 7, name: '../a.txt' }] });
  backlog.issues = [target];
  const project = {
    key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'none', projectSearch: true,
    allowedHosts: ['example.com'],
  };
  config = {
    backlog: { host: 'example.backlog.jp' }, dataDir, pollSeconds: 60,
    limits: { workMinutes: 1, verifyMinutes: 1, usd: 5, memoryGb: 6 }, projects: [project, { ...project, key: 'OTHER', allowedHosts: ['other.example.com'] }],
  };
  steps = createSteps({
    client: new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY }),
    git: new Git(), config, ai: AI, llmApiKey: KEY, label: 'test-label',
    images: new Map([['PROJ', 'proj-image'], ['OTHER', 'other-image']]), proxyImage: 'base-image',
  });
  request = issueRequest({ issue: target, comments: [comment({ content: '頼みます' })], project });
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await backlog.close();
  await removeTree(root);
});

async function prepare() {
  const workspace = steps.createWorkspace(request);
  return { workspace, origin: await steps.prepare(request, workspace) };
}

type Created = { args: string[]; env: Record<string, string> };
const createdFor = async (name: string): Promise<Created> => JSON.parse(await readFile(join(binDir, `${name}-created.json`), 'utf8'));
const passedTo = ({ args, env }: Created) => Object.fromEntries(
  args.flatMap((each, index) => (args[index - 1] === '--env' && !each.includes('=') ? [[each, env[each]]] : [])));
const networkOf = ({ args }: Created) => args[args.indexOf('--network') + 1];
const dockerCalls = async (): Promise<string[][]> =>
  (await readFile(join(binDir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));

async function readLog(): Promise<string> {
  const names = await readdir(join(dataDir, 'logs'));
  assert.equal(names.length, 1);
  assert.match(names[0] ?? '', /^PROJ-1-\d{8}T\d{9}Z\.log$/);
  return readFile(join(dataDir, 'logs', names[0] ?? ''), 'utf8');
}

test('準備から後片付けまでを、部品をつないで進める', async () => {
  const { workspace, origin } = await prepare();
  assert.equal(workspace.branch, 'feature/PROJ-1');
  assert.deepEqual(origin, { repositoryUrl: remote, startCommit: await git(remote, 'rev-parse', 'main') });
  assert.equal(await readFile(join(workspace.materials, 'attachments', '.._a.txt'), 'utf8'), '添付の中身');
  assert.match(await readFile(join(workspace.materials, 'comments.md'), 'utf8'), /頼みます/);
  assert.match(await readFile(join(workspace.materials, 'request.md'), 'utf8'), /依頼者 が、.*に依頼した\n.*表示名は AI /);

  const run = await steps.runAgent(request, workspace);
  assert.deepEqual(run, { accepted: { tool: 'submit', arguments: submitted }, exitCode: undefined, timedOut: false, cancelled: false });
  const work = await createdFor('work');
  const { args } = work;
  assert.equal(args.at(-1), 'run-agent');
  assert.ok(args.includes('proj-image'));
  assert.match(args[args.indexOf('--name') + 1] ?? '', /^backlog-agent-work-[0-9a-f-]{36}$/);
  assert.equal(args[args.indexOf('--label') + 1], 'test-label');
  assert.equal(networkOf(work), `${args[args.indexOf('--name') + 1]}-proxy`);
  assert.deepEqual(args.flatMap((each, index) => (args[index - 1] === '--mount' ? [each] : [])), [
    `type=bind,source=${workspace.repo},target=/work/repo`,
    `type=bind,source=${workspace.materials},target=/work/materials,readonly`,
    `type=bind,source=${workspace.requests},target=/work/requests`,
    `type=bind,source=${workspace.responses},target=/work/responses,readonly`,
  ]);
  assert.ok(args.includes(`TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`));
  const { HTTPS_PROXY, HTTP_PROXY, https_proxy, http_proxy, NO_PROXY, no_proxy, NODE_USE_ENV_PROXY, ...passed } = passedTo(work);
  assert.equal(HTTPS_PROXY, 'http://proxy:3128');
  assert.deepEqual(passed, {
    LLM_BASE_URL: 'http://proxy:3129', LLM_BUDGET_USD: '5', PROJECT_SEARCH: 'true',
    GIT_AUTHOR_NAME: AI.name, GIT_AUTHOR_EMAIL: AI.mailAddress,
    GIT_COMMITTER_NAME: AI.name, GIT_COMMITTER_EMAIL: AI.mailAddress,
  });

  const submittedCommit = await git(workspace.repo, 'rev-parse', 'HEAD');
  await commitFile(workspace.repo, 'after-submit.txt');
  const { commit, hasNewCommits } = await steps.importCommits(request, workspace, origin);
  assert.equal(commit, submittedCommit);
  assert.equal(hasNewCommits, true);
  const verification = await steps.verify(request, workspace, commit);
  assert.deepEqual(verification, { kind: 'skipped' });
  await steps.push(workspace);
  assert.equal(await git(remote, 'rev-parse', 'feature/PROJ-1'), commit);

  const opened = await steps.openPullRequest(request, workspace, submitted, verification);
  assert.deepEqual(opened, { url: `${backlog.url}/git/PROJ/website/pullRequests/1`, change: 'created' });
  const sent = backlog.requests.find((each) => each.method === 'POST')?.body;
  assert.deepEqual(sent, {
    summary: `件名 ${KEY}`,
    description: `説明 ${KEY}\n\n自動検証: なし\n関連する課題: PROJ-1`,
    base: 'staging', branch: 'feature/PROJ-1', issueId: String(request.issue.id), assigneeId: '20',
  });

  await steps.report(request, workspace, { kind: 'pullRequest', ...opened, report: '報告', openItems: [`確認 ${KEY}`] });
  const [started, reported] = backlog.updates;
  assert.deepEqual(started, { comment: START_COMMENT, statusId: '2' });
  assert.equal(reported?.assigneeId, '20');
  assert.ok(reported?.comment?.endsWith(`報告\n\n## 確認してほしいこと\n- 確認 ${KEY}`), reported?.comment);
  await steps.discard(workspace);
  assert.deepEqual(await readdir(join(dataDir, 'work')), []);

  const log = await readLog();
  assert.doesNotMatch(log, new RegExp(KEY));
  assert.match(log, /Z 結果: PR を作成しました。\n/);
});

test('作業のプロキシには、依頼のプロジェクトの通信先と API キーを渡し、取り出しのコンテナはどこにもつながない', async () => {
  const { workspace } = await prepare();
  await steps.runAgent(request, workspace);
  const proxy = await createdFor('work-proxy');
  assert.deepEqual(proxy.args.slice(-2), ['base-image', 'run-proxy']);
  assert.deepEqual(passedTo(proxy), { ALLOWED_HOSTS: 'registry.npmjs.org example.com', LLM_API_KEY: KEY });
  assert.equal(networkOf(await createdFor('bundle')), 'none');
  assert.ok((await dockerCalls()).every((args) => !args.join(' ').includes(KEY)));
});

test('検証のプロキシには、作業と同じ通信先を渡し、API キーは渡さない', async () => {
  request.project = { ...request.project, verify: 'npm test' };
  await useDocker('process.exit(0);');
  assert.deepEqual(await steps.verify(request, steps.createWorkspace(request), 'commit'), { kind: 'passed' });
  const proxy = await createdFor('verify-proxy');
  assert.deepEqual(proxy.args.slice(-2), ['base-image', 'run-proxy']);
  assert.deepEqual(passedTo(proxy), { ALLOWED_HOSTS: 'registry.npmjs.org example.com' });
  const verification = await createdFor('verify');
  assert.match(networkOf(verification)!, /^backlog-agent-verify-.*-proxy$/);
  assert.ok(!('LLM_BASE_URL' in passedTo(verification)));
});

test('検証しないプロジェクトでは、検証のためのネットワークもプロキシも作らない', async () => {
  assert.deepEqual(await steps.verify(request, steps.createWorkspace(request), 'commit'), { kind: 'skipped' });
  assert.deepEqual(await dockerCalls(), []);
});

test('開いている PR があれば、作らずに件名と説明を置き換え、その URL を返す', async () => {
  backlog.pullRequests = [pullRequest({ number: 3 })];
  const { workspace } = await prepare();
  const opened = await steps.openPullRequest(request, workspace, submitted, { kind: 'skipped' });
  assert.deepEqual(opened, { url: `${backlog.url}/git/PROJ/website/pullRequests/3`, change: 'updated' });
  assert.ok(!backlog.requests.some((each) => each.method === 'POST'));
  const sent = backlog.requests.filter((each) => each.method === 'PATCH');
  assert.deepEqual(sent.map((each) => each.body), [{
    summary: `件名 ${KEY}`,
    description: `説明 ${KEY}\n\n自動検証: なし\n関連する課題: PROJ-1`,
  }]);
});

test('課題用ブランチの PR の件名、説明、コメントを、資料に入れる', async () => {
  backlog.pullRequests = [pullRequest({ number: 3 })];
  backlog.pullRequestComments.set(3, [pullRequestComment({ content: 'ここを直してください' })]);
  const { workspace } = await prepare();
  assert.match(await readFile(join(workspace.materials, 'pull-requests.md'), 'utf8'), /^# PR #3（Open）\n[^]*PR の件名\n[^]*PR の説明\n[^]*ここを直してください\n$/);
});

test('調べられるプロジェクトでは、ドキュメントの一覧を資料に入れる', async () => {
  backlog.activeDocuments = [{ id: 'a', name: '公開の手順' }];
  const { workspace } = await prepare();
  assert.match(await readFile(join(workspace.materials, 'documents.md'), 'utf8'), /^- a 公開の手順$/m);
});

test('調べられないプロジェクトでは、ドキュメントの一覧を取得せず、資料にも入れない', async () => {
  request.project = { ...request.project, projectSearch: false };
  const { workspace } = await prepare();
  assert.ok(!(await readdir(workspace.materials)).includes('documents.md'));
  assert.equal(backlog.lastQuery('/documents/tree'), undefined);
});

test('ドキュメントの一覧を取得できなければ、準備に失敗する', async () => {
  backlog.failNext(500, undefined, { method: 'GET', path: /\/documents\/tree$/ });
  await assert.rejects(prepare(), /documents\/tree が 500/);
});

test('開いている PR が2つあれば、新しいほうを置き換える', async () => {
  backlog.pullRequests = [pullRequest({ number: 9 }), pullRequest({ number: 3 })];
  const opened = await steps.openPullRequest(request, steps.createWorkspace(request), submitted, { kind: 'skipped' });
  assert.match(opened.url, /\/pullRequests\/9$/);
});

test('閉じた PR しかなければ、書き換えずに新しい PR を作る', async () => {
  backlog.pullRequests = [pullRequest({ number: 3, status: { id: 2, name: 'Closed' } })];
  const opened = await steps.openPullRequest(request, steps.createWorkspace(request), submitted, { kind: 'skipped' });
  assert.deepEqual(opened, { url: `${backlog.url}/git/PROJ/website/pullRequests/4`, change: 'created' });
  assert.equal(backlog.pullRequests[0]?.summary, 'PR の件名');
});

test('課題用ブランチから統合先への PR がすでにあるかを、閉じたものも含めて調べる', async () => {
  const workspace = steps.createWorkspace(request);
  assert.equal(await steps.hasPullRequest(request, workspace), false);
  backlog.pullRequests = [pullRequest({ status: { id: 2, name: 'Closed' } })];
  assert.equal(await steps.hasPullRequest(request, workspace), true);
});

test('思わぬエラーは、課題には書かず、伏せ字にしてログに書く', async () => {
  await steps.report(request, steps.createWorkspace(request), {
    kind: 'failure', stage: '準備', reason: `git clone に失敗しました: ${KEY}`, isExplained: false,
  });
  assert.equal(backlog.updates[0]?.assigneeId, '20');
  assert.doesNotMatch(backlog.updates[0]?.comment ?? '', /git clone/);
  assert.match(await readLog(), /結果: 準備で失敗しました\ngit clone に失敗しました: \*\*\*\n/);
});

test('検証の出力は、プロジェクトの記法のコードブロックに入れる', async () => {
  request.textFormat = 'backlog';
  await steps.report(request, steps.createWorkspace(request), {
    kind: 'failure', stage: '検証', reason: '理由', isExplained: true, output: '出力',
  });
  assert.match(backlog.updates[0]?.comment ?? '', /\n\n\{code\}\n出力\n\{\/code\}\n\n/);
});

test('検証が検証の時間の上限を超えたら、作業の時間の上限を待たずに、時間切れの不合格にする', { timeout: 20_000 }, async () => {
  Object.assign(config.limits, { workMinutes: 60, verifyMinutes: 1 });
  request.project = { ...request.project, verify: 'npm test' };
  await useDocker('setTimeout(() => {}, 10_000);');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const verifying = steps.verify(request, steps.createWorkspace(request), 'commit');
    while (!(await readdir(binDir)).includes('verify-pid'));
    mock.timers.tick(60_000);
    assert.deepEqual(await verifying, { kind: 'failed', command: 'npm test', timedOut: true, outputTail: '' });
  } finally {
    mock.timers.reset();
  }
});

test('応答を書けなければ、コンテナを止めてから失敗する', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  await useDocker(`
    fs.rmSync(mounts['/work/responses'], { recursive: true });
    request({ tool: 'ask', arguments: { question: '質問' } });
    setInterval(() => {}, 1000);
  `);
  await assert.rejects(steps.runAgent(request, workspace), { code: 'ENOENT' });
});

test('着手を伝えない質問を受け付けたら、課題の状態を変えず、動き続けるコンテナを、時間切れを待たずに止める', async () => {
  const { workspace } = await prepare();
  await useDocker(`
    request({ tool: 'ask', arguments: { question: '質問' } });
    setInterval(() => {}, 1000);
  `);
  const run = await steps.runAgent(request, workspace);
  assert.deepEqual(run, { accepted: { tool: 'ask', arguments: { question: '質問' } }, exitCode: undefined, timedOut: false, cancelled: false });
  assert.deepEqual(backlog.updates, []);
  const [response] = await readdir(workspace.responses);
  assert.equal(JSON.parse(await readFile(join(workspace.responses, response ?? ''), 'utf8')).accepted, true);
});

test('断った要求では、コンテナを止めない', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  await useDocker(`
    (async () => {
      for (const name of ['1', '2'].map((each) => each.repeat(8) + '-1111-4111-8111-111111111111.json')) {
        const response = request({ tool: 'ask', arguments: {} }, name);
        await responded(response);
      }
      process.exit(3);
    })();
  `);
  const run = await steps.runAgent(request, workspace);
  assert.deepEqual(run, { accepted: undefined, exitCode: 3, timedOut: false, cancelled: false });
});

test('コミットし忘れた変更があれば submit を断り、コミットしたあとの submit を受け付ける', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  await useDocker(`
    (async () => {
      const git = (...rest) => execFileSync('git', ['-C', mounts['/work/repo'], ...rest], { env });
      const submit = ${JSON.stringify({ tool: 'submit', arguments: submitted })};
      fs.writeFileSync(mounts['/work/repo'] + '/forgotten.txt', '');
      await start();
      await responded(request(submit, '11111111-1111-4111-8111-111111111111.json'));
      git('add', 'forgotten.txt');
      git('commit', '--quiet', '-m', 'agent');
      request(submit, '22222222-2222-4222-8222-222222222222.json');
      setInterval(() => {}, 1000);
    })();
  `);
  const { accepted } = await steps.runAgent(request, workspace);
  assert.deepEqual(accepted, { tool: 'submit', arguments: submitted });
  const [, first, second] = await Promise.all((await readdir(workspace.responses)).sort().map(async (name) =>
    JSON.parse(await readFile(join(workspace.responses, name), 'utf8'))));
  assert.equal(first.accepted, false);
  assert.match(first.message, /^\?\? forgotten\.txt$/m);
  assert.equal(second.accepted, true);
});

const submitRepeatedly = `
  (async () => {
    const submit = ${JSON.stringify({ tool: 'submit', arguments: submitted })};
    fs.writeFileSync(mounts['/work/repo'] + '/forgotten.txt', '');
    await start();
    const responses = [1, 2, 3, 4].map((each) => request(submit, String(each).repeat(8) + '-1111-4111-8111-111111111111.json'));
    while (!responses.some((each) => fs.existsSync(each))) await sleep(20);
    process.exit(3);
  })();
`;
const bundleCount = async () => (await dockerCalls()).filter(([command, ...args]) =>
  command === 'create' && args.some((each) => each.startsWith('backlog-agent-bundle-'))).length;

test('submit が続けて出されても、確認の合間に課題を取得し直し、担当者が変わっていれば残りを確かめない', { timeout: 20_000 }, async () => {
  config.pollSeconds = 0.1;
  const { workspace } = await prepare();
  await useDocker(submitRepeatedly);
  const running = steps.runAgent(request, workspace);
  while (await bundleCount() === 0) await sleep(20);
  reassign();
  assert.equal((await running).cancelled, true);
  assert.equal(await bundleCount(), 1);
});

for (const [name, minutes, checks] of [
  ['過ぎるまでは、残りの submit も確かめる', 4, 4], ['過ぎたら、残りの submit を確かめない', 5, 1],
] as const) {
  test(`作業の時間の上限から5分を${name}`, { timeout: 20_000 }, async () => {
    const { workspace } = await prepare();
    await useDocker(submitRepeatedly);
    const running = steps.runAgent(request, workspace);
    while (await bundleCount() === 0) await sleep(20);
    const later = performance.now() + (config.limits.workMinutes + minutes) * 60_000;
    const clock = mock.method(performance, 'now', () => later);
    try {
      assert.equal((await running).accepted, undefined);
      assert.equal(await bundleCount(), checks);
    } finally {
      clock.mock.restore();
    }
  });
}

test('コンテナの用意がすぐに失敗しても、常駐プロセスを落とさずに例外を投げる', async () => {
  const { workspace } = await prepare();
  process.env.PATH = '/nonexistent';
  await assert.rejects(steps.runAgent(request, workspace), /ENOENT/);
});

test('コンテナが終わる直前の要求も受け付ける', async () => {
  const { workspace } = await prepare();
  await useDocker(`
    request({ tool: 'ask', arguments: { question: '質問' } });
    process.exit(1);
  `);
  const run = await steps.runAgent(request, workspace);
  assert.deepEqual(run, { accepted: { tool: 'ask', arguments: { question: '質問' } }, exitCode: 1, timedOut: false, cancelled: false });
});

test('コンテナが終わったときに要求がいくつか残っていても、受け付けるまで順に処理する', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  await useDocker(`
    for (const each of ['1', '2', '3']) request({ tool: 'ask', arguments: {} }, each.repeat(8) + '-1111-4111-8111-111111111111.json');
    request({ tool: 'ask', arguments: { question: '質問' } }, '44444444-1111-4111-8111-111111111111.json');
    process.exit(1);
  `);
  const { accepted } = await steps.runAgent(request, workspace);
  assert.deepEqual(accepted, { tool: 'ask', arguments: { question: '質問' } });
});

const searchThenSubmit = `
  (async () => {
    const response = request({ tool: 'search_project', arguments: { keyword: '公開' } }, '22222222-2222-4222-8222-222222222222.json');
    await responded(response);
    await start();
    request({ tool: 'submit', arguments: { title: '件名', description: '説明', report: fs.readFileSync(response, 'utf8'), openItems: [] } });
    setInterval(() => {}, 1000);
  })();
`;

for (const [name, projectSearch, accepted, pattern] of [
  ['調べられるプロジェクトでは、結果を返して作業を続けさせる', true, true, /公開の手順/],
  ['調べられないプロジェクトでは、直接置かれた要求も、探さずに断る', false, false, /調べられません/],
] as const) {
  test(name, async () => {
    request.project = { ...request.project, projectSearch };
    backlog.issues.push(issue({ summary: '公開の手順' }));
    const { workspace } = await prepare();
    await useDocker(searchThenSubmit);
    const { accepted: submission } = await steps.runAgent(request, workspace);
    assert.equal(submission?.tool, 'submit');
    const created = await createdFor('work');
    assert.equal(created.env.PROJECT_SEARCH, String(projectSearch));
    const response = JSON.parse((submission as SubmitRequest).arguments.report);
    assert.equal(response.accepted, accepted);
    assert.match(response.message, pattern);
    assert.equal(backlog.requests.some((each) => each.query.keyword !== undefined), projectSearch);
  });
}

const alice = { id: 30, name: 'alice' };
const reassign = () => (request.issue.assignee = alice);
const close = () => (request.issue.status = { id: 4, name: '完了' });

for (const [name, change] of [['担当者が変わったら', reassign], ['課題が完了したら', close]] as const) {
  test(`作業中に${name}、時間切れを待たずにコンテナを止める`, { timeout: 20_000 }, async () => {
    config.pollSeconds = 0.1;
    const { workspace } = await prepare();
    await useDocker('setInterval(() => {}, 1000);');
    const running = steps.runAgent(request, workspace);
    change();
    assert.deepEqual(await running, { accepted: undefined, exitCode: undefined, timedOut: false, cancelled: true });
    assert.equal(await steps.isCancelled(request), true);
  });
}

test('作業中に課題を取得できなければ、ログに残して作業を続け、次の間隔で確かめ直す', { timeout: 20_000 }, async () => {
  config.pollSeconds = 0.1;
  const { workspace } = await prepare();
  await useDocker('setInterval(() => {}, 1000);');
  backlog.failNext(500, undefined, { method: 'GET', path: /\/issues\/PROJ-1$/ });
  const running = steps.runAgent(request, workspace);
  while (!(await readLog().catch(() => '')).includes('課題を取得できませんでした')) await sleep(50);
  reassign();
  assert.equal((await running).cancelled, true);
  assert.match(await readLog(), /課題を取得できませんでした: GET \/api\/v2\/issues\/PROJ-1 が 500/);
});

test('担当者がエージェント用アカウントのままで、完了していなければ、取り消しとみなさない', async () => {
  assert.equal(await steps.isCancelled(request), false);
});

test('作業中に担当者が変わっていれば、報告のコメントだけを付け、担当者を変えない', async () => {
  reassign();
  await steps.report(request, steps.createWorkspace(request), { kind: 'question', question: '質問' });
  assert.equal(backlog.updates.length, 1);
  assert.match(backlog.updates[0]?.comment ?? '', /質問$/);
  assert.equal(backlog.updates[0]?.assigneeId, undefined);
  assert.deepEqual(request.issue.assignee, alice);
});

test('課題が完了していても、担当者がエージェント用アカウントのままなら依頼者に戻す', async () => {
  close();
  await steps.report(request, steps.createWorkspace(request), { kind: 'cancelled' });
  assert.equal(backlog.updates[0]?.assigneeId, '20');
});

for (const [name, outcome, notifies] of [
  ['PR の報告', { kind: 'pullRequest', url: 'url', change: 'created', report: '報告', openItems: [] }, true],
  ['変更なしの報告', { kind: 'noChange', report: '報告', openItems: [] }, true],
  ['質問', { kind: 'question', question: '質問' }, false],
  ['失敗の報告', { kind: 'failure', stage: '作業', reason: '理由', isExplained: true }, false],
  ['取り消しの報告', { kind: 'cancelled' }, false],
  ['中断の報告', { kind: 'interrupted' }, false],
] as const) {
  test(`作業を始めたあとに付いたコメントを反映していないことを、${name}には${notifies ? '書く' : '書かない'}`, async () => {
    backlog.comments = [
      ...request.comments, comment({ content: START_COMMENT, createdUser: AI }),
      comment({ content: '追加のお願い', createdUser: requester }), comment({ content: null, createdUser: requester }),
    ];
    await steps.report(request, steps.createWorkspace(request), outcome);
    assert.equal(backlog.updates[0]?.comment?.endsWith(`\n\n${lateCommentsNotice(1)}`), notifies);
  });
}

test('作業を始めたあとに付いたコメントがなければ、反映していないことを書かない', async () => {
  backlog.comments = [...request.comments, comment({ content: START_COMMENT, createdUser: AI })];
  await steps.report(request, steps.createWorkspace(request), { kind: 'noChange', report: '報告', openItems: [] });
  assert.match(backlog.updates[0]?.comment ?? '', /報告$/);
});

test('コメントを取得できずに報告できなくても、結果はログに残す', async () => {
  backlog.failNext(500, undefined, { method: 'GET', path: /\/comments$/ });
  await assert.rejects(steps.report(request, steps.createWorkspace(request), { kind: 'noChange', report: '報告', openItems: [] }), /500/);
  assert.match(await readLog(), /結果: [^]*報告/);
});

test('着手を伝えられたら、課題を処理中にしてコメントし、作業を続けさせる', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  assert.deepEqual(backlog.updates, []);
  await useDocker('start().then(() => process.exit(3));');
  const run = await steps.runAgent(request, workspace);
  assert.deepEqual(run, { accepted: undefined, exitCode: 3, timedOut: false, cancelled: false });
  assert.deepEqual(backlog.updates, [{ comment: START_COMMENT, statusId: '2' }]);
  assert.match(await readLog(), /Z 着手を課題に知らせました\n/);
});

for (const [name, change] of [['担当者が変わって', () => reassign()], ['課題が完了して', () => close()]] as const) {
  test(`着手を伝えられたときに${name}いれば、処理中にせず、次の間隔を待たずにコンテナを止める`, { timeout: 20_000 }, async () => {
    const { workspace } = await prepare();
    await useDocker('start(); setInterval(() => {}, 1000);');
    change();
    const run = await steps.runAgent(request, workspace);
    assert.deepEqual(run, { accepted: undefined, exitCode: undefined, timedOut: false, cancelled: true });
    assert.deepEqual(backlog.updates, []);
  });
}

test('着手を課題に知らせられなければ、コンテナを止めてから失敗する', { timeout: 20_000 }, async () => {
  const { workspace } = await prepare();
  await useDocker('start(); setInterval(() => {}, 1000);');
  backlog.failNext(500, undefined, { method: 'PATCH', path: /\/issues\/PROJ-1$/ });
  await assert.rejects(steps.runAgent(request, workspace), /500/);
  await assert.rejects(readFile(join(binDir, 'work-pid')), { code: 'ENOENT' });
});

test('課題と PR には、制御文字を除いた文を送り、件名は1行にする', async () => {
  const workspace = steps.createWorkspace(request);
  const dirty = `\x1b[31m赤\x1b[0m\x07\r\n\t本\x00文\x9f`;
  await steps.openPullRequest(
    request, workspace, { title: `件\n\n名\u2028\x08です`, description: dirty, report: '報告', openItems: [] }, { kind: 'skipped' });
  const sent = backlog.requests.find((each) => each.method === 'POST')?.body;
  assert.equal(sent?.summary, '件 名 です');
  assert.ok(sent?.description?.startsWith('赤\n\t本文\n\n'), JSON.stringify(sent?.description));

  await steps.report(request, workspace, { kind: 'question', question: dirty });
  assert.match(backlog.updates[0]?.comment ?? '', /^赤\n\t本文$/);
});
