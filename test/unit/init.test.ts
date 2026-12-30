import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { loadSettings } from '../../src/daemon/settings.ts';
import { shellQuote } from '../../src/init/env-file.ts';
import { init } from '../../src/init/init.ts';
import { PromptClosedError, type Prompter } from '../../src/init/prompter.ts';
import { packageRoot } from '../../src/package-root.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { failBuilds, installFakeDocker, setDockerVersion } from '../support/fake-docker.ts';
import { createFakeLogger } from '../support/fake-logger.ts';
import { AI } from '../support/fixtures.ts';
import { createRemote, git } from '../support/git.ts';

const LLM_KEY = 'sk-test-init-0123456789';
const USUAL_SSH = '通常の SSH 設定を使用する';
const KEY_FILE = 'エージェント用アカウントの秘密鍵ファイルを指定する';
const originalEnv = { PATH: process.env.PATH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND };
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

let root: string;
let binDir: string;
let directory: string;
let backlog: FakeBacklog;

const answers = [
  'example.backlog.jp', FakeBacklog.API_KEY, 'はい', LLM_KEY, 'PROJ', 'website', USUAL_SSH, 'main', 'staging', 'none', 'はい',
];
const withKey = (...paths: string[]) =>
  [...answers.slice(0, 6), ...paths.flatMap((path) => [KEY_FILE, path]), ...answers.slice(7)];

function scripted(planned: (string | Error)[]) {
  const remaining = [...planned];
  const questions: string[] = [];
  const { logger, messages } = createFakeLogger();
  const next = (question: string): string => {
    questions.push(question);
    const answer = remaining.shift();
    assert.ok(answer !== undefined, `答えを用意していない質問です: ${question}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const prompter: Prompter = {
    ask: async (question, defaultAnswer) => next(question) || defaultAnswer!,
    secret: async (question) => next(question),
    async choose(question, options) {
      const index = options.indexOf(next(question));
      assert.ok(index >= 0, `${question} の選択肢にありません: ${options.join(', ')}`);
      return index;
    },
  };
  return {
    ...prompter,
    logger,
    said: () => messages.join('\n'),
    asked: (question: string) => questions.filter((each) => each === question).length,
  };
}

const run = ({ logger, ...prompter }: ReturnType<typeof scripted>) =>
  init({ directory, prompter, logger, baseUrlOf: () => backlog.url });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'init-')));
  binDir = join(root, 'bin');
  directory = join(root, 'home', '.backlog-agent-runner');
  await mkdir(join(root, 'home'));
  await mkdir(binDir);
  await installFakeDocker(binDir);
  process.env.PATH = `${binDir}${delimiter}${originalEnv.PATH}`;

  backlog = await FakeBacklog.start();
  backlog.sshUrl = await createRemote(root, 'staging');
});

afterEach(async () => {
  process.env.PATH = originalEnv.PATH;
  if (originalEnv.GIT_SSH_COMMAND === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = originalEnv.GIT_SSH_COMMAND;
  await backlog.close();
  await removeTree(root);
});

test('最後まで答えると、start で読める設定ができ、ディレクトリと .env は自分だけが読める', async () => {
  await run(scripted(answers));
  const settings = await loadSettings(directory, {});
  assert.deepEqual(settings.config, {
    backlog: { host: 'example.backlog.jp' }, dataDir: join(directory, 'data'), pollSeconds: 60,
    limits: { workMinutes: 60, verifyMinutes: 15, usd: 5, memoryGb: 6 },
    projects: [{ key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'none', projectSearch: true, allowedHosts: [] }],
  });
  assert.deepEqual([settings.backlogApiKey, settings.llmApiKey], [FakeBacklog.API_KEY, LLM_KEY]);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, '.env'))).mode & 0o777, 0o600);
});

test('ほかのユーザーも読めるディレクトリがすでにあれば、自分だけが読めるように直す', async () => {
  await mkdir(directory);
  await chmod(directory, 0o755);
  await run(scripted(answers));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
});

test('ブランチと検証のコマンドは、何も入れなければ、既定のブランチと none になる', async () => {
  await run(scripted([...answers.slice(0, 7), '', '', '', 'はい']));
  const [project] = (await loadSettings(directory, {})).config.projects;
  assert.deepEqual([project!.baseBranch, project!.targetBranch, project!.verify], ['main', 'main', 'none']);
});

for (const [answer, projectSearch] of [['はい', true], ['いいえ', false]] as const) {
  test(`プロジェクト内の課題とドキュメントを調べさせるかに「${answer}」と答えると、設定に projectSearch: ${projectSearch} を書く`, async () => {
    await run(scripted([...answers.slice(0, -1), answer]));
    const written = parse(await readFile(join(directory, 'config.yaml'), 'utf8'));
    assert.equal(written.projects.PROJ.projectSearch, projectSearch);
  });
}

test('プロジェクトを ID で答えても、設定にはキーを書く', async () => {
  await run(scripted([...answers.slice(0, 4), String(backlog.projectId), ...answers.slice(5)]));
  assert.equal((await loadSettings(directory, {})).config.projects[0]!.key, 'PROJ');
});

for (const [name, position, returnsTo, wrong, reason] of [
  ['API キー', 1, 0, 'wrong-key', /401/],
  ['プロジェクト', 4, 4, 'NONE', /404/],
  ['ブランチ', 7, 7, 'none', /none ブランチが見つかりません/],
] as const) {
  test(`${name}を間違えると、理由を示して質問をやり直す`, async () => {
    const prompter = scripted([...answers.slice(0, position), wrong, ...answers.slice(returnsTo)]);
    await run(prompter);
    await loadSettings(directory, {});
    assert.match(prompter.said(), reason);
    assert.ok(!prompter.said().includes('wrong-key'));
  });
}

test('リポジトリのないプロジェクトなら、プロジェクトの質問に戻る', async () => {
  backlog.repositories.set('EMPTY', []);
  const prompter = scripted([...answers.slice(0, 4), 'EMPTY', ...answers.slice(4)]);
  await run(prompter);
  assert.match(prompter.said(), /EMPTY[^\n]*リポジトリがありません/);
  assert.equal((await loadSettings(directory, {})).config.projects[0]!.key, 'PROJ');
});

test('アカウントの名前に「いいえ」と答えると、API キーの質問に戻る', async () => {
  const prompter = scripted([...answers.slice(0, 2), 'いいえ', ...answers]);
  await run(prompter);
  assert.equal(prompter.asked('エージェント用の Backlog アカウントの API キーを入力してください'), 2);
});

test('鍵のファイルを選ぶと、その鍵だけを使う GIT_SSH_COMMAND を書く', async () => {
  const keyPath = join(root, "it's #1 & 50% key");
  await writeFile(keyPath, '');
  const prompter = scripted(withKey(keyPath));
  await run(prompter);
  assert.equal(prompter.asked('秘密鍵ファイルのパスを入力してください（.pub が付かないファイル）'), 1);
  const env: NodeJS.ProcessEnv = {};
  await loadSettings(directory, env);
  assert.equal(env.GIT_SSH_COMMAND, `ssh -F /dev/null -i ${shellQuote(keyPath)} -o IdentitiesOnly=yes`);
});

test('鍵のファイルが読めなければ、理由を示して接続の質問に戻り、~/ はホームとして扱う', async () => {
  const keyPath = join(root, 'key');
  await writeFile(keyPath, '');
  const fromHome = `~/${relative(homedir(), keyPath)}`;
  const prompter = scripted(withKey(join(root, 'no-such-key'), fromHome));
  await run(prompter);
  assert.match(prompter.said(), /no-such-key/);
  const env: NodeJS.ProcessEnv = {};
  await loadSettings(directory, env);
  assert.ok(env.GIT_SSH_COMMAND!.includes(` ${shellQuote(keyPath)} `), env.GIT_SSH_COMMAND);
});

for (const [state, inherited, written] of [
  ['あれば、start がそれを使わないように ssh を', 'ssh -i other', 'ssh'], ['なければ、何も', undefined, undefined],
] as const) {
  test(`通常の SSH 設定を選ぶと、シェルに GIT_SSH_COMMAND が${state}書く`, async () => {
    if (inherited === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = inherited;
    await run(scripted(answers));
    const env: NodeJS.ProcessEnv = {};
    await loadSettings(directory, env);
    assert.equal(env.GIT_SSH_COMMAND, written);
    assert.equal(process.env.GIT_SSH_COMMAND, written);
  });
}

test('接続できなければ、理由を示して接続の質問に戻る', async () => {
  const { sshUrl } = backlog;
  backlog.sshUrl = join(root, 'none.git');
  const prompter = scripted([...answers.slice(0, 7), new PromptClosedError()]);
  await assert.rejects(run(prompter), PromptClosedError);
  assert.match(prompter.said(), /接続できませんでした/);
  backlog.sshUrl = sshUrl;
});

test('入力に答えられない方法でだけ接続できなければ、パスフレーズのない鍵か ssh-agent が要ることを示す', async () => {
  const failed = join(root, 'failed');
  await writeFile(join(binDir, 'git'), `#!/bin/sh
case "$*" in *--symref*) [ -e '${failed}' ] || { touch '${failed}'; echo denied >&2; exit 1; } ;; esac
exec '${realGit}' "$@"
`);
  await chmod(join(binDir, 'git'), 0o755);
  const prompter = scripted([...answers.slice(0, 7), ...answers.slice(6)]);
  await run(prompter);
  assert.match(prompter.said(), /パスフレーズのない鍵[\s\S]*ssh-agent/);
});

test('リポジトリにブランチがなければ、最初のコミットを push するよう示して、何も書かずに終わる', async () => {
  backlog.sshUrl = join(root, 'empty.git');
  await git(root, 'init', '--quiet', '--bare', backlog.sshUrl);
  await assert.rejects(run(scripted(answers)), /最初のコミットを push/);
  assert.deepEqual(await readdir(join(root, 'home')), []);
});

for (const file of ['config.yaml', '.env']) {
  test(`${file} がすでにあれば、質問も上書きもせずに終わる`, async () => {
    await mkdir(directory);
    await writeFile(join(directory, file), 'mine');
    await assert.rejects(run(scripted([])), new RegExp(file.replace('.', '\\.')));
    assert.equal(await readFile(join(directory, file), 'utf8'), 'mine');
  });
}

for (const version of ['27.5.1', 'dev']) {
  test(`Docker の版が ${version} なら、質問をせずに、必要な版を示して終わる`, async () => {
    await setDockerVersion(binDir, version);
    await assert.rejects(run(scripted([])), { message: `Docker 28.0 以降が必要です（現在は ${version}）` });
  });
}

for (const version of ['28.0.0', '29.1.0-rc.1']) {
  test(`Docker の版が ${version} なら、最後まで進む`, async () => {
    await setDockerVersion(binDir, version);
    await run(scripted(answers));
  });
}

test('アカウントと鍵、調べさせるかを選ぶときの注意と、次のコマンド、見本の場所を示す', async () => {
  const prompter = scripted(answers);
  await run(prompter);
  assert.match(prompter.said(), new RegExp(`${AI.name}[\\s\\S]*担当する課題は、すべて作業の対象になります`));
  assert.match(prompter.said(), /自分の Backlog アカウントの鍵で接続すると、自分の名前で push されます/);
  assert.match(prompter.said(), /プロジェクト内の課題やドキュメントにパスワードなどが書かれていると、エージェントにも渡ります/);
  assert.match(prompter.said(), /backlog-agent-runner start/);
  assert.ok(prompter.said().includes(join(packageRoot, 'images', 'examples')));
  for (const key of [FakeBacklog.API_KEY, LLM_KEY]) assert.ok(!prompter.said().includes(key));
});

test('途中でやめると、何も書かない', async () => {
  await assert.rejects(run(scripted([...answers.slice(0, 5), new PromptClosedError()])), PromptClosedError);
  assert.deepEqual(await readdir(join(root, 'home')), []);
});

test('ベースイメージのビルドに失敗しても、設定は残る', async () => {
  await failBuilds(binDir);
  await assert.rejects(run(scripted(answers)), /ビルドに失敗しました/);
  await loadSettings(directory, {});
});
