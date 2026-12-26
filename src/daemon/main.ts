import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BacklogClient } from './backlog.ts';
import type { ProjectConfig } from './config.ts';
import { checkDocker, removeContainersBeforeExit, removeLeftoverContainers } from './container.ts';
import { messageOf } from './error-message.ts';
import { Git } from './git.ts';
import { assertImageExists, prepareImages } from './images.ts';
import { reportInterrupted } from './interrupted.ts';
import { acquireLock } from './lock.ts';
import { findNext, runLoop } from './loop.ts';
import { NO_REQUESTER_COMMENT } from './messages.ts';
import { processIssue } from './process-issue.ts';
import { removeTree } from './remove-tree.ts';
import { assertNotRoot, loadSettings } from './settings.ts';
import { clearCurrentIssue, clearReady, writeCurrentIssue, writeReady } from './state-files.ts';
import { createSteps } from './steps.ts';

export const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);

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

async function assertBranchesExist(client: BacklogClient, git: Git, project: ProjectConfig): Promise<void> {
  const { branches } = await git.remoteBranches(await client.getRepositorySshUrl(project));
  for (const name of [project.baseBranch, project.targetBranch]) {
    if (branches.includes(name)) continue;
    throw new Error(
      `Backlog Git の ${project.repository} に ${name} ブランチがありません。設定の baseBranch と targetBranch を確かめてください`,
    );
  }
}

export async function start({ directory, env, backlogBaseUrl }: {
  directory: string; env: NodeJS.ProcessEnv; backlogBaseUrl?: string;
}): Promise<never> {
  assertNotRoot();
  const { config, backlogApiKey, llmApiKey } = await loadSettings(directory, env);

  const git = new Git();
  await git.assertSupported();
  await checkDocker();
  if (!acquireLock(directory)) throw new Error('すでに動いています。同じユーザーで2つ同時には動かせません');
  await clearReady(config.dataDir);

  const client = new BacklogClient({
    baseUrl: backlogBaseUrl ?? `https://${config.backlog.host}`, apiKey: backlogApiKey,
  });
  const ai = await client.getMyself();
  const projects: { id: number; config: ProjectConfig }[] = [];
  for (const project of config.projects) {
    projects.push({ id: (await client.getProject(project.key)).id, config: project });
  }

  const label = `backlog-agent-runner=${ai.id}`;
  exitOnSignal(git, label);
  await removeLeftoverContainers(label);
  const work = join(config.dataDir, 'work');
  for (const each of [work, join(config.dataDir, 'logs')]) await mkdir(each, { recursive: true });
  for (const name of await readdir(work)) await removeTree(join(work, name));

  await reportInterrupted({ client, ai, directory, log });

  for (const project of config.projects) await assertBranchesExist(client, git, project);
  const images = await prepareImages({ directory, config });
  const steps = createSteps({ client, git, config, images, ai, llmApiKey, label });
  await writeReady(config.dataDir, ai.name);
  log(`依頼を待ちます（アカウント: ${ai.name}、プロジェクト: ${config.projects.map(({ key }) => key).join(', ')}）`);

  return runLoop({
    findNext: () => findNext(client, { projects, ai }),
    async work(request) {
      log(`${request.issue.issueKey} の作業を始めます`);
      await assertImageExists(images.get(request.project.key)!);
      await writeCurrentIssue(directory, request.issue.issueKey);
      await processIssue(request, {
        ...steps,
        async report(...reported) {
          await steps.report(...reported);
          await clearCurrentIssue(directory);
        },
      }, config.limits);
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
