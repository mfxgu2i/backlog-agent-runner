import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../logger.ts';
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
import { removeLeftoverNetworks } from './proxy.ts';
import { removeTree } from './remove-tree.ts';
import { removeOldLogs } from './request-log.ts';
import { assertNotRoot, loadSettings, logDirectory, workDirectory } from './settings.ts';
import { clearCurrentIssue, clearReady, writeCurrentIssue, writeReady } from './state-files.ts';
import { createSteps } from './steps.ts';

function stopOnSignal(git: Git, label: string) {
  const stopping = new AbortController();
  let isWorking = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping.signal.aborted) return;
    stopping.abort();
    logger.info('stop', `${signal} を受信したため、Git を停止し、コンテナを削除して終了します`);
    try {
      git.stop();
      removeContainersBeforeExit(label);
    } catch (error) {
      logger.error('stop', `終了処理に失敗しました: ${messageOf(error)}`);
      process.exit(1);
    }
    if (!isWorking) process.exit(0);
    logger.info('stop', '作業中の課題に報告してから終了します');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  return {
    stopping: stopping.signal,
    async finishBeforeExit(work: () => Promise<void>): Promise<void> {
      isWorking = true;
      await work();
      if (stopping.signal.aborted) process.exit(0);
      isWorking = false;
    },
  };
}

async function assertBranchesExist(client: BacklogClient, git: Git, project: ProjectConfig): Promise<void> {
  const { branches } = await git.remoteBranches(await client.getRepositorySshUrl(project));
  for (const name of [project.baseBranch, project.targetBranch]) {
    if (branches.includes(name)) continue;
    throw new Error(
      `Backlog Git の ${project.repository} に ${name} ブランチがありません。設定の baseBranch と targetBranch を確認してください`,
    );
  }
}

export async function start({ directory, env, backlogBaseUrl, pollSeconds }: {
  directory: string; env: NodeJS.ProcessEnv; backlogBaseUrl?: string; pollSeconds?: number;
}): Promise<never> {
  assertNotRoot();
  const { config, backlogApiKey, llmApiKey } = await loadSettings(directory, env);

  const git = new Git();
  await git.assertSupported();
  await checkDocker();
  if (!acquireLock(directory)) throw new Error('すでに起動しています。同じユーザーで同時に2つは起動できません');
  await clearReady(config.dataDir);

  const client = new BacklogClient({
    baseUrl: backlogBaseUrl ?? `https://${config.backlog.host}`, apiKey: backlogApiKey,
  });
  const ai = await client.getMyself();
  logger.success('account', `エージェント用アカウント: ${ai.name}`);
  const projects: { id: number; config: ProjectConfig }[] = [];
  for (const project of config.projects) {
    projects.push({ id: (await client.getProject(project.key)).id, config: project });
  }

  const label = `backlog-agent-runner=${ai.id}`;
  const { stopping, finishBeforeExit } = stopOnSignal(git, label);
  await removeLeftoverContainers(label);
  await removeLeftoverNetworks(label).catch((error: unknown) =>
    logger.warn('start', `残ったネットワークを消せませんでした: ${messageOf(error)}`));
  const work = workDirectory(config.dataDir);
  const logs = logDirectory(config.dataDir);
  for (const each of [work, logs]) await mkdir(each, { recursive: true });
  for (const name of await readdir(work)) await removeTree(join(work, name));

  await reportInterrupted({ client, ai, directory, log: (message) => logger.warn('work', message) });

  for (const project of config.projects) await assertBranchesExist(client, git, project);
  logger.info('image', 'イメージを準備しています...');
  const images = await prepareImages({ directory, config });
  const steps = createSteps({
    client, git, config, images: images.projects, proxyImage: images.base, ai, llmApiKey, label,
  });
  await writeReady(config.dataDir, ai.name);
  logger.success('ready', `依頼の受け付けを開始しました（プロジェクト: ${config.projects.map(({ key }) => key).join(', ')}）`);

  return runLoop({
    findNext: () => findNext(client, { projects, ai }),
    async work(request) {
      logger.info('work', `${request.issue.issueKey} の作業を開始します`);
      for (const image of [images.projects.get(request.project.key)!, images.base]) await assertImageExists(image);
      await removeOldLogs(logs, new Date()).catch((error: unknown) =>
        logger.warn('log', `古いログを消せませんでした: ${messageOf(error)}`));
      await finishBeforeExit(async () => {
        await writeCurrentIssue(directory, request.issue.issueKey);
        await processIssue(request, {
          ...steps,
          async report(...reported) {
            await steps.report(...reported);
            await clearCurrentIssue(directory);
          },
        }, config.limits, stopping);
      });
      logger.info('work', `${request.issue.issueKey} の作業が終了しました`);
    },
    async releaseWithoutRequester(issue) {
      logger.warn('work', `${issue.issueKey} は依頼者が分からないため、担当者を外します`);
      await client.commentAndAssign(issue.issueKey, NO_REQUESTER_COMMENT, null);
    },
    sleep: () => sleep((pollSeconds ?? config.pollSeconds) * 1000),
    log: (message) => logger.warn('poll', message),
  });
}
