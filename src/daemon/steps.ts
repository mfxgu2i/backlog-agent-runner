import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isOpen, isRequested, type BacklogClient, type User } from './backlog.ts';
import { BUNDLE_FILE, bundleOrFindProblem } from './bundle.ts';
import type { Config } from './config.ts';
import type { ContainerResult } from './container.ts';
import { writeDocumentIndex } from './documents.ts';
import { messageOf } from './error-message.ts';
import type { Git } from './git.ts';
import { RequestInbox } from './inbox.ts';
import { createLookup } from './lookup.ts';
import { writeMaterials } from './materials.ts';
import { commentFor, lateCommentsNotice, pullRequestDescription, START_COMMENT } from './messages.ts';
import { stripControlCharacters } from './output-text.ts';
import type { IssueRequest, Outcome, Steps, Workspace } from './process-issue.ts';
import { runContainerBehindProxy, type ProxiedContainerOptions, type ProxySettings } from './proxy.ts';
import { writePullRequests } from './pull-requests.ts';
import { removeTree } from './remove-tree.ts';
import { RequestLog, timestamp } from './request-log.ts';
import { logDirectory, workDirectory } from './settings.ts';
import { verify } from './verify.ts';

const SCAN_INTERVAL_MS = 1000;
const MINUTE_MS = 60_000;
const REQUEST_GRACE_MS = 5 * MINUTE_MS;
const KINDS_WITH_LATE_COMMENTS: Outcome['kind'][] = ['pullRequest', 'noChange'];

async function runUntilAccepted(
  inbox: RequestInbox, options: ProxiedContainerOptions,
  watch: { isCancelled(): boolean; check(): Promise<void>; intervalMs: number },
): Promise<ContainerResult> {
  const stop = new AbortController();
  const running = runContainerBehindProxy(options, stop.signal);
  // Date だと、スリープや時刻の変更で、コンテナの時間の上限より先に期限が来ることがある
  const deadline = performance.now() + options.timeoutMs + REQUEST_GRACE_MS;
  const waitForEnd = () => Promise.race([running.then(() => true), sleep(SCAN_INTERVAL_MS, false)]);
  let nextCheck = Date.now() + watch.intervalMs;
  try {
    let hasEnded = await waitForEnd();
    while (!inbox.accepted && !watch.isCancelled() && performance.now() < deadline) {
      if (!await inbox.handleNext()) {
        if (hasEnded) break;
        hasEnded = await waitForEnd();
      }
      if (inbox.accepted || watch.isCancelled() || Date.now() < nextCheck) continue;
      await watch.check();
      nextCheck = Date.now() + watch.intervalMs;
    }
  } finally {
    stop.abort();
    await running;
  }
  return running;
}

export function createSteps({ client, git, config, images, proxyImage, ai, llmApiKey, label }: {
  client: BacklogClient; git: Git; config: Config; images: Map<string, string>; proxyImage: string;
  ai: User & { mailAddress: string }; llmApiKey: string; label: string;
}): Steps {
  const containerFor = (purpose: string, { project }: IssueRequest, { log }: Workspace) =>
    ({
      name: `backlog-agent-${purpose}-${randomUUID()}`, label, image: images.get(project.key)!,
      memoryGb: config.limits.memoryGb, log,
    });

  const proxyFor = ({ project }: IssueRequest): ProxySettings => ({ image: proxyImage, allowedHosts: project.allowedHosts });

  const isCancelled = async ({ issue }: IssueRequest) => !isRequested(await client.getIssue(issue.issueKey), ai);

  async function countLateComments({ issue, comments }: IssueRequest): Promise<number> {
    const known = new Set(comments.map(({ id }) => id));
    const current = await client.getIssueComments(issue.issueKey);
    return current.filter(({ id, content, createdUser }) => content && createdUser?.id !== ai.id && !known.has(id)).length;
  }

  return {
    createWorkspace({ issue }) {
      const name = `${issue.issueKey}-${timestamp(new Date())}`;
      const directory = join(workDirectory(config.dataDir), name);
      return {
        directory,
        repo: join(directory, 'repo'),
        materials: join(directory, 'materials'),
        requests: join(directory, 'requests'),
        responses: join(directory, 'responses'),
        bundle: join(directory, 'bundle'),
        bare: join(directory, 'bare'),
        branch: `feature/${issue.issueKey}`,
        log: new RequestLog(join(logDirectory(config.dataDir), `${name}.log`), llmApiKey),
      };
    },

    async prepare(request, { directory, repo, materials, requests, responses, bundle, branch }) {
      const { issue, project } = request;
      for (const each of [directory, repo, materials, requests, responses, bundle]) await mkdir(each);
      const repositoryUrl = await client.getRepositorySshUrl(project);
      const { startCommit } = await git.cloneForWork({
        url: repositoryUrl, directory: repo, branch,
        baseBranch: project.baseBranch, targetBranch: project.targetBranch,
      });
      await writeMaterials(materials, { request, ai, client });
      await writePullRequests(materials, { client, project, issueId: issue.id, branch });
      if (project.projectSearch) await writeDocumentIndex(materials, await client.getActiveDocuments(issue.projectId));
      return { repositoryUrl, startCommit };
    },

    async runAgent(request, workspace) {
      let cancelled = false;
      const inbox = new RequestInbox(workspace, {
        async start() {
          cancelled = await isCancelled(request);
          if (cancelled) return '依頼が取り消されました。作業を終えてください。';
          await client.commentAndStart(request.issue.issueKey, START_COMMENT);
          workspace.log.line('着手を課題に知らせました');
          return undefined;
        },
        async findProblem({ tool }) {
          if (tool !== 'submit') return undefined;
          workspace.log.line('コミットの確認と取り出し: 開始');
          return bundleOrFindProblem({
            ...containerFor('bundle', request, workspace),
            repository: workspace.repo, branch: workspace.branch, outputDirectory: workspace.bundle,
          });
        },
        lookup: request.project.projectSearch
          ? createLookup({ client, projectId: request.issue.projectId, log: workspace.log })
          : undefined,
      });
      const { exitCode, timedOut } = await runUntilAccepted(inbox, {
        ...containerFor('work', request, workspace),
        command: ['run-agent'],
        mounts: [
          { source: workspace.repo, target: '/work/repo', readOnly: false },
          { source: workspace.materials, target: '/work/materials', readOnly: true },
          { source: workspace.requests, target: '/work/requests', readOnly: false },
          { source: workspace.responses, target: '/work/responses', readOnly: true },
        ],
        env: {
          LLM_BUDGET_USD: String(config.limits.usd),
          PROJECT_SEARCH: String(request.project.projectSearch),
          GIT_AUTHOR_NAME: ai.name,
          GIT_AUTHOR_EMAIL: ai.mailAddress,
          GIT_COMMITTER_NAME: ai.name,
          GIT_COMMITTER_EMAIL: ai.mailAddress,
        },
        proxy: { ...proxyFor(request), llmApiKey },
        timeoutMs: config.limits.workMinutes * MINUTE_MS,
      }, {
        intervalMs: config.pollSeconds * 1000,
        isCancelled: () => cancelled,
        async check() {
          cancelled = await isCancelled(request).catch((error: unknown) => {
            workspace.log.line(`課題を取得できませんでした: ${messageOf(error)}`);
            return false;
          });
        },
      });
      return { accepted: inbox.accepted, exitCode, timedOut, cancelled };
    },

    importCommits({ project }, workspace, { repositoryUrl, startCommit }) {
      return git.importCommits({
        url: repositoryUrl,
        bareDirectory: workspace.bare,
        bundle: join(workspace.bundle, BUNDLE_FILE),
        branch: workspace.branch,
        startCommit,
        baseBranch: project.baseBranch,
        targetBranch: project.targetBranch,
      });
    },

    async hasPullRequest({ project, issue }, { branch }) {
      return (await client.getPullRequests(project, { issueId: issue.id, branch })).length > 0;
    },

    verify(request, workspace, commit) {
      return verify({
        ...containerFor('verify', request, workspace),
        command: request.project.verify,
        bareDirectory: workspace.bare,
        commit,
        proxy: proxyFor(request),
        timeoutMs: config.limits.verifyMinutes * MINUTE_MS,
      });
    },

    isCancelled,

    push(workspace) {
      return git.push({ bareDirectory: workspace.bare, branch: workspace.branch });
    },

    async openPullRequest({ project, issue, requester }, { branch }, submitted, verification) {
      const texts = {
        summary: stripControlCharacters(submitted.title).replace(/[\n\u2028\u2029]+/g, ' '),
        description: stripControlCharacters(pullRequestDescription(submitted, verification, issue.issueKey)),
      };
      const open = (await client.getPullRequests(project, { issueId: issue.id, branch })).findLast(isOpen);
      if (!open) {
        const number = await client.createPullRequest(project, {
          ...texts, branch, issueId: issue.id, assigneeId: requester.id,
        });
        return { url: client.pullRequestUrl(project, number), change: 'created' };
      }
      await client.updatePullRequest(project, open.number, texts);
      return { url: client.pullRequestUrl(project, open.number), change: 'updated' };
    },

    async report(request, { log }, outcome) {
      const { issue, requester, textFormat } = request;
      const result = stripControlCharacters(commentFor(outcome, textFormat));
      log.line(`結果: ${outcome.kind === 'failure' ? `${outcome.stage}で失敗しました\n${stripControlCharacters(outcome.reason)}` : result}`);
      const lateComments = KINDS_WITH_LATE_COMMENTS.includes(outcome.kind) ? await countLateComments(request) : 0;
      const comment = lateComments > 0 ? `${result}\n\n${lateCommentsNotice(lateComments)}` : result;
      const { assignee } = await client.getIssue(issue.issueKey);
      if (assignee?.id === ai.id) await client.commentAndAssign(issue.issueKey, comment, requester.id);
      else await client.comment(issue.issueKey, comment);
    },

    discard(workspace) {
      return removeTree(workspace.directory);
    },
  };
}
