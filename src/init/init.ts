import { access, chmod, constants, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify } from 'yaml';
import { BacklogClient } from '../daemon/backlog.ts';
import { NO_VERIFICATION } from '../daemon/config.ts';
import { checkDocker } from '../daemon/container.ts';
import { messageOf } from '../daemon/error-message.ts';
import { readIfExists } from '../daemon/files.ts';
import { Git } from '../daemon/git.ts';
import { prepareBaseImage } from '../daemon/images.ts';
import { assertNotRoot, CONFIG_FILE, ENV_FILE } from '../daemon/settings.ts';
import { packageRoot } from '../package-root.ts';
import { formatEnv, shellQuote } from './env-file.ts';
import type { Prompter } from './prompter.ts';

type Branches = Awaited<ReturnType<Git['remoteBranches']>>;

async function askAccount(
  prompter: Prompter, baseUrlOf: (host: string) => string,
): Promise<{ host: string; apiKey: string; client: BacklogClient }> {
  let host: string | undefined;
  for (;;) {
    host = await prompter.ask('Backlog のホスト名（例: example.backlog.jp）', host);
    const apiKey = await prompter.secret('AI アカウントの API キー');
    const client = new BacklogClient({ baseUrl: baseUrlOf(host), apiKey });
    try {
      const { name } = await client.getMyself();
      prompter.say(`アカウントの名前: ${name}\nこのアカウントが担当の課題はすべて作業の対象になります。`);
    } catch (error) {
      prompter.say(`アカウントを取得できません: ${messageOf(error)}`);
      continue;
    }
    const answer = await prompter.choose('AI アカウントの名前で合っていますか', ['はい', 'いいえ']);
    if (answer === 0) return { host, apiKey, client };
  }
}

async function askProject(
  prompter: Prompter, client: BacklogClient,
): Promise<{ projectKey: string; repositories: { name: string; sshUrl: string }[] }> {
  for (;;) {
    const answer = await prompter.ask('対象にするプロジェクトのキー');
    try {
      const { projectKey } = await client.getProject(answer);
      const repositories = await client.getRepositories(projectKey);
      if (repositories.length > 0) return { projectKey, repositories };
      prompter.say(`${projectKey} には Git のリポジトリがありません。`);
    } catch (error) {
      prompter.say(`プロジェクトを取得できません: ${messageOf(error)}`);
    }
  }
}

async function useKeyFile(answer: string): Promise<string> {
  const path = resolve(answer.replace(/^~(?=\/)/, homedir()));
  await access(path, constants.R_OK);
  return `ssh -F /dev/null -i ${shellQuote(path)} -o IdentitiesOnly=yes`;
}

async function connect(git: Git, url: string): Promise<Branches> {
  await git.connectWithTerminal(url);
  return git.remoteBranches(url).catch((error: unknown) => {
    throw new Error([
      messageOf(error),
      '常駐プロセスは、パスフレーズの質問に答えられません。パスフレーズのない鍵を使うか、ssh-agent に鍵を登録してください。',
    ].join('\n'), { cause: error });
  });
}

async function askConnection(
  prompter: Prompter, git: Git, url: string,
): Promise<{ sshCommand: string | undefined; branches: Branches }> {
  prompter.say('自分の Backlog アカウントの鍵で接続すると、自分の名前で push されます。AI アカウントに登録した鍵を使ってください。');
  const usualCommand = process.env.GIT_SSH_COMMAND === undefined ? undefined : 'ssh';
  for (;;) {
    const choice = await prompter.choose(
      'Backlog Git への接続に使う鍵', ['ふだんの SSH の設定を使う', 'AI アカウントの鍵のファイルを指定する']);
    const keyFile = choice === 1 ? await prompter.ask('秘密鍵のファイル（.pub が付かないほう）') : undefined;
    try {
      const sshCommand = keyFile ? await useKeyFile(keyFile) : usualCommand;
      if (sshCommand) process.env.GIT_SSH_COMMAND = sshCommand;
      else delete process.env.GIT_SSH_COMMAND;
      return { sshCommand, branches: await connect(git, url) };
    } catch (error) {
      prompter.say(`Backlog Git に接続できません: ${messageOf(error)}`);
    }
  }
}

async function askBranch(prompter: Prompter, question: string, { branches, defaultBranch }: Branches): Promise<string> {
  for (;;) {
    const branch = await prompter.ask(question, defaultBranch);
    if (branches.includes(branch)) return branch;
    prompter.say(`Backlog Git に ${branch} ブランチがありません。`);
  }
}

export async function init({ directory, prompter, baseUrlOf = (host) => `https://${host}` }: {
  directory: string; prompter: Prompter; baseUrlOf?: (host: string) => string;
}): Promise<void> {
  assertNotRoot();
  const configPath = join(directory, CONFIG_FILE);
  const envPath = join(directory, ENV_FILE);
  for (const path of [configPath, envPath]) {
    if (await readIfExists(path) !== undefined) throw new Error(`${path} がすでにあるので、設定を作りませんでした`);
  }
  const git = new Git();
  await git.assertSupported();
  await checkDocker();

  const { host, apiKey, client } = await askAccount(prompter, baseUrlOf);
  const llmApiKey = await prompter.secret('LLM の API キー');
  const { projectKey, repositories } = await askProject(prompter, client);
  const repository = repositories[await prompter.choose('対象のリポジトリ', repositories.map(({ name }) => name))]!;
  const { sshCommand, branches } = await askConnection(prompter, git, repository.sshUrl);
  if (branches.branches.length === 0) {
    throw new Error(`${repository.name} にブランチがありません。最初のコミットを push してから、もう一度 init を実行してください`);
  }
  const baseBranch = await askBranch(prompter, '作業を始める元のブランチ', branches);
  const targetBranch = await askBranch(prompter, 'PR の統合先のブランチ', branches);
  const verify = await prompter.ask('検証のコマンド', NO_VERIFICATION);

  const env = formatEnv({
    BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY: apiKey,
    BACKLOG_AGENT_RUNNER_LLM_API_KEY: llmApiKey,
    ...(sshCommand && { GIT_SSH_COMMAND: sshCommand }),
  });
  const config = stringify({
    backlog: { host },
    dataDir: join(directory, 'data'),
    pollSeconds: 60,
    limits: { workMinutes: 60, verifyMinutes: 15, usd: 5 },
    projects: { [projectKey]: { repository: repository.name, baseBranch, targetBranch, verify } },
  });
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o700);
  await writeFile(envPath, env, { flag: 'wx', mode: 0o600 });
  await writeFile(configPath, config, { flag: 'wx' });
  prompter.say(`設定を書きました: ${configPath}\nベースイメージを用意します。初めてのときは時間がかかります。`);

  await prepareBaseImage();
  prompter.say([
    '準備ができました。次のコマンドで、依頼を待ち始めます。',
    '  backlog-agent-runner start',
    'プロジェクトに必要なソフトウェアがあれば、Dockerfile を書いて、設定の dockerfile に指定してください。',
    `見本: ${join(packageRoot, 'images', 'examples')}`,
  ].join('\n'));
}
