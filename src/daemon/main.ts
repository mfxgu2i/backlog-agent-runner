import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BacklogClient } from './backlog.ts';
import { parseConfig, type ProjectConfig } from './config.ts';
import { checkDocker, removeContainersBeforeExit, removeLeftoverContainers } from './container.ts';
import { messageOf } from './error-message.ts';
import { Git } from './git.ts';
import { findNext, runLoop } from './loop.ts';
import { NO_REQUESTER_COMMENT } from './messages.ts';
import { processIssue } from './process-issue.ts';
import { removeTree } from './remove-tree.ts';
import { createSteps } from './steps.ts';

const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);

function requiredVariable(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new Error(`環境変数 ${name} がありません`);
  if (value !== value.trim()) throw new Error(`環境変数 ${name} の前後に空白や改行があります。取り除いて起動してください`);
  return value;
}

function exitOnSignal(git: Git, label: string): void {
  const exit = (signal: NodeJS.Signals) => {
    log(`${signal} を受けたので、Git を止め、コンテナを消して終わります`);
    try {
      git.killRunning();
      removeContainersBeforeExit(label);
    } catch (error) {
      log(`片付けに失敗しました: ${messageOf(error)}`);
      process.exit(1);
    }
    process.exit(0);
  };
  process.on('SIGINT', exit);
  process.on('SIGTERM', exit);
  process.on('SIGHUP', exit);
}

export async function start({ configPath, env, backlogBaseUrl }: {
  configPath: string; env: NodeJS.ProcessEnv; backlogBaseUrl?: string;
}): Promise<never> {
  if (process.getuid!() === 0) throw new Error('root では動かせません。root でないユーザーで起動してください');

  const config = parseConfig(await readFile(configPath, 'utf8'));
  const backlogApiKey = requiredVariable(env, 'BACKLOG_API_KEY');
  const llmApiKey = requiredVariable(env, 'LLM_API_KEY');

  const git = new Git();
  await git.version();
  await checkDocker();

  const client = new BacklogClient({
    baseUrl: backlogBaseUrl ?? `https://${config.backlog.host}`, apiKey: backlogApiKey,
  });
  const ai = await client.getMyself();
  const projects: { id: number; config: ProjectConfig }[] = [];
  for (const project of config.projects) {
    projects.push({ id: await client.getProjectId(project.key), config: project });
  }

  const label = `backlog-agent-runner=${ai.id}`;
  await removeLeftoverContainers(label);
  const work = join(config.dataDir, 'work');
  for (const directory of [work, join(config.dataDir, 'logs')]) await mkdir(directory, { recursive: true });
  for (const name of await readdir(work)) await removeTree(join(work, name));

  const steps = createSteps({ client, git, config, ai, llmApiKey, label });
  exitOnSignal(git, label);
  log(`依頼を待ちます（${config.projects.map((project) => project.key).join(', ')}）`);

  return runLoop({
    findNext: () => findNext(client, { projects, ai }),
    async work(request) {
      log(`${request.issue.issueKey} の作業を始めます`);
      await processIssue(request, steps, config.limits);
      log(`${request.issue.issueKey} の作業を終えました`);
    },
    async releaseWithoutRequester(issue) {
      log(`${issue.issueKey} は依頼者が分からないので、担当者を外します`);
      await client.commentAndAssign(issue.issueKey, NO_REQUESTER_COMMENT, null);
    },
    sleep: () => sleep(config.pollSeconds * 1000),
    log,
  });
}

if (import.meta.main) {
  try {
    const configPath = process.argv[2];
    if (!configPath) throw new Error('使い方: node src/daemon/main.ts <設定ファイル>');
    await start({ configPath, env: process.env });
  } catch (error) {
    log(messageOf(error));
    process.exit(1);
  }
}
