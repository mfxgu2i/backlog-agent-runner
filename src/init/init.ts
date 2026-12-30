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
import type { Logger } from '../logger.ts';
import { packageRoot } from '../package-root.ts';
import { formatEnv, shellQuote } from './env-file.ts';
import type { Prompter } from './prompter.ts';

type Branches = Awaited<ReturnType<Git['remoteBranches']>>;

async function askAccount(
  prompter: Prompter, logger: Logger, baseUrlOf: (host: string) => string,
): Promise<{ host: string; apiKey: string; client: BacklogClient }> {
  let host: string | undefined;
  for (;;) {
    host = await prompter.ask('Backlog のホスト名を入力してください（例: example.backlog.jp）', host);
    const apiKey = await prompter.secret('エージェント用の Backlog アカウントの API キーを入力してください');
    const client = new BacklogClient({ baseUrl: baseUrlOf(host), apiKey });
    try {
      const { name } = await client.getMyself();
      logger.success('account', `アカウント名: ${name}`);
      logger.warn('account', 'このアカウントが担当する課題は、すべて作業の対象になります');
    } catch (error) {
      logger.error('account', `アカウントを取得できませんでした: ${messageOf(error)}`);
      continue;
    }
    const answer = await prompter.choose('このアカウントをエージェント用として使用しますか？', ['はい', 'いいえ']);
    if (answer === 0) return { host, apiKey, client };
  }
}

async function askProject(
  prompter: Prompter, logger: Logger, client: BacklogClient,
): Promise<{ projectKey: string; repositories: { name: string; sshUrl: string }[] }> {
  for (;;) {
    const answer = await prompter.ask('対象のプロジェクトキーを入力してください');
    try {
      const { projectKey } = await client.getProject(answer);
      const repositories = await client.getRepositories(projectKey);
      if (repositories.length > 0) return { projectKey, repositories };
      logger.error('project', `${projectKey} には Git リポジトリがありません`);
    } catch (error) {
      logger.error('project', `プロジェクトを取得できませんでした: ${messageOf(error)}`);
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
      '依頼の受け付け中は、パスフレーズを入力できません。パスフレーズのない鍵を使用するか、ssh-agent に鍵を登録してください。',
    ].join('\n'), { cause: error });
  });
}

async function askConnection(
  prompter: Prompter, logger: Logger, git: Git, url: string,
): Promise<{ sshCommand: string | undefined; branches: Branches }> {
  logger.warn('git', '自分の Backlog アカウントの鍵で接続すると、自分の名前で push されます。エージェント用アカウントに登録した鍵を使用してください');
  const usualCommand = process.env.GIT_SSH_COMMAND === undefined ? undefined : 'ssh';
  for (;;) {
    const choice = await prompter.choose(
      'Backlog Git への接続に使用する鍵を選択してください',
      ['通常の SSH 設定を使用する', 'エージェント用アカウントの秘密鍵ファイルを指定する']);
    const keyFile = choice === 1 ? await prompter.ask('秘密鍵ファイルのパスを入力してください（.pub が付かないファイル）') : undefined;
    try {
      const sshCommand = keyFile ? await useKeyFile(keyFile) : usualCommand;
      if (sshCommand) process.env.GIT_SSH_COMMAND = sshCommand;
      else delete process.env.GIT_SSH_COMMAND;
      return { sshCommand, branches: await connect(git, url) };
    } catch (error) {
      logger.error('git', `Backlog Git に接続できませんでした: ${messageOf(error)}`);
    }
  }
}

async function askBranch(
  prompter: Prompter, logger: Logger, question: string, { branches, defaultBranch }: Branches,
): Promise<string> {
  for (;;) {
    const branch = await prompter.ask(question, defaultBranch);
    if (branches.includes(branch)) return branch;
    logger.error('git', `Backlog Git に ${branch} ブランチが見つかりません`);
  }
}

export async function init({ directory, prompter, logger, baseUrlOf = (host) => `https://${host}` }: {
  directory: string; prompter: Prompter; logger: Logger; baseUrlOf?: (host: string) => string;
}): Promise<void> {
  assertNotRoot();
  const configPath = join(directory, CONFIG_FILE);
  const envPath = join(directory, ENV_FILE);
  for (const path of [configPath, envPath]) {
    if (await readIfExists(path) !== undefined) throw new Error(`${path} がすでに存在するため、設定を作成しませんでした`);
  }
  const git = new Git();
  await git.assertSupported();
  await checkDocker();

  const { host, apiKey, client } = await askAccount(prompter, logger, baseUrlOf);
  const llmApiKey = await prompter.secret('LLM の API キーを入力してください');
  const { projectKey, repositories } = await askProject(prompter, logger, client);
  const repository = repositories[await prompter.choose('対象のリポジトリを選択してください', repositories.map(({ name }) => name))]!;
  const { sshCommand, branches } = await askConnection(prompter, logger, git, repository.sshUrl);
  if (branches.branches.length === 0) {
    throw new Error(`${repository.name} にブランチがありません。最初のコミットを push してから、もう一度 init を実行してください`);
  }
  const baseBranch = await askBranch(prompter, logger, '作業の起点にするブランチを入力してください', branches);
  const targetBranch = await askBranch(prompter, logger, 'PR のマージ先のブランチを入力してください', branches);
  const verify = await prompter.ask('検証コマンドを入力してください', NO_VERIFICATION);
  logger.warn('project', 'プロジェクト内の課題やドキュメントにパスワードなどが書かれていると、エージェントにも渡ります');
  const projectSearch = await prompter.choose('エージェントに、このプロジェクト内の課題とドキュメントを調べさせますか？', ['はい', 'いいえ']) === 0;

  const env = formatEnv({
    BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY: apiKey,
    BACKLOG_AGENT_RUNNER_LLM_API_KEY: llmApiKey,
    ...(sshCommand && { GIT_SSH_COMMAND: sshCommand }),
  });
  const config = stringify({
    backlog: { host },
    dataDir: join(directory, 'data'),
    pollSeconds: 60,
    limits: { workMinutes: 60, verifyMinutes: 15, usd: 5, memoryGb: 6 },
    projects: { [projectKey]: { repository: repository.name, baseBranch, targetBranch, verify, projectSearch } },
  });
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o700);
  await writeFile(envPath, env, { flag: 'wx', mode: 0o600 });
  await writeFile(configPath, config, { flag: 'wx' });
  logger.success('config', `設定ファイルを作成しました: ${configPath}`);
  logger.info('image', 'ベースイメージを準備しています（初回は時間がかかります）...');

  await prepareBaseImage();
  logger.success('ready', '準備が完了しました。依頼の受け付けを開始するには、次のコマンドを実行してください\n  backlog-agent-runner start');
  logger.info('image', [
    'プロジェクトに必要なソフトウェアがある場合は、Dockerfile を作成し、設定ファイルの dockerfile に指定してください',
    `  サンプル: ${join(packageRoot, 'images', 'examples')}`,
  ].join('\n'));
}
