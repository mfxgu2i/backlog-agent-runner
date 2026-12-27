import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isOpen, isRequested, type BacklogClient, type User } from './backlog.ts';
import { bundleCommits } from './bundle.ts';
import type { Config } from './config.ts';
import { runContainer, type ContainerOptions, type ContainerResult } from './container.ts';
import { messageOf } from './error-message.ts';
import type { Git } from './git.ts';
import { RequestInbox } from './inbox.ts';
import { attachmentFileName, writeMaterials } from './materials.ts';
import { commentFor, lateCommentsNotice, pullRequestDescription, START_COMMENT } from './messages.ts';
import { stripControlCharacters } from './output-text.ts';
import type { IssueRequest, Outcome, Steps, Workspace } from './process-issue.ts';
import { writePullRequests } from './pull-requests.ts';
import { removeTree } from './remove-tree.ts';
import { RequestLog, timestamp } from './request-log.ts';
import { hideSecret } from './secret.ts';
import { findUncommitted } from './uncommitted.ts';
import { verify } from './verify.ts';

const SCAN_INTERVAL_MS = 1000;
const MINUTE_MS = 60_000;
const KINDS_WITH_AGENT_REPLY: Outcome['kind'][] = ['pullRequest', 'noChange', 'question'];

async function runUntilAccepted(
  inbox: RequestInbox, options: ContainerOptions,
  watch: { isCancelled(): boolean; check(): Promise<void>; intervalMs: number },
): Promise<ContainerResult> {
  const stop = new AbortController();
  const running = runContainer(options, stop.signal);
  let nextCheck = Date.now() + watch.intervalMs;
  try {
    let hasEnded = false;
    while (!hasEnded && !inbox.accepted && !watch.isCancelled()) {
      hasEnded = await Promise.race([running.then(() => true), sleep(SCAN_INTERVAL_MS, false)]);
      await inbox.scan();
      if (hasEnded || inbox.accepted || watch.isCancelled() || Date.now() < nextCheck) continue;
      await watch.check();
      nextCheck = Date.now() + watch.intervalMs;
    }
  } finally {
    stop.abort();
    await running;
  }
  return running;
}

export function createSteps({ client, git, config, images, ai, llmApiKey, label }: {
  client: BacklogClient; git: Git; config: Config; images: Map<string, string>;
  ai: User & { mailAddress: string }; llmApiKey: string; label: string;
}): Steps {
  const clean = (text: string) => hideSecret(stripControlCharacters(text), llmApiKey);

  const containerFor = (purpose: string, { project }: IssueRequest, { log }: Workspace) =>
    ({ name: `backlog-agent-${purpose}-${randomUUID()}`, label, image: images.get(project.key)!, log });

  const isCancelled = async ({ issue }: IssueRequest) => !isRequested(await client.getIssue(issue.issueKey), ai);

  async function countLateComments({ issue, comments }: IssueRequest): Promise<number> {
    const known = new Set(comments.map(({ id }) => id));
    const current = await client.getIssueComments(issue.issueKey);
    return current.filter(({ id, content, createdUser }) => content && createdUser?.id !== ai.id && !known.has(id)).length;
  }

  return {
    createWorkspace({ issue }) {
      const name = `${issue.issueKey}-${timestamp(new Date())}`;
      const directory = join(config.dataDir, 'work', name);
      return {
        directory,
        repo: join(directory, 'repo'),
        materials: join(directory, 'materials'),
        requests: join(directory, 'requests'),
        responses: join(directory, 'responses'),
        bundle: join(directory, 'bundle'),
        bare: join(directory, 'bare'),
        branch: `feature/${issue.issueKey}`,
        log: new RequestLog(join(config.dataDir, 'logs', `${name}.log`), llmApiKey),
      };
    },

    async prepare(request, { directory, repo, materials, requests, responses, branch }) {
      const { issue, project } = request;
      for (const each of [directory, repo, materials, requests, responses]) await mkdir(each);
      const repositoryUrl = await client.getRepositorySshUrl(project);
      const { startCommit } = await git.cloneForWork({
        url: repositoryUrl, directory: repo, branch,
        baseBranch: project.baseBranch, targetBranch: project.targetBranch,
      });
      const attachments: { fileName: string; content: Uint8Array }[] = [];
      for (const attachment of issue.attachments) {
        const content = await client.downloadAttachment(issue.issueKey, attachment.id);
        attachments.push({ fileName: attachmentFileName(attachment), content });
      }
      await writeMaterials(materials, { request, ai, attachments });
      await writePullRequests(materials, { client, project, issueId: issue.id, branch });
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
          workspace.log.line('コミットし忘れの確認: 開始');
          return findUncommitted({
            ...containerFor('check', request, workspace), repository: workspace.repo, branch: workspace.branch,
          });
        },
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
          LLM_API_KEY: llmApiKey,
          LLM_BUDGET_USD: String(config.limits.usd),
          GIT_AUTHOR_NAME: ai.name,
          GIT_AUTHOR_EMAIL: ai.mailAddress,
          GIT_COMMITTER_NAME: ai.name,
          GIT_COMMITTER_EMAIL: ai.mailAddress,
        },
        network: 'bridge',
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

    async importCommits(request, workspace, { repositoryUrl, startCommit }) {
      const { project } = request;
      const bundle = await bundleCommits({
        ...containerFor('bundle', request, workspace),
        repository: workspace.repo,
        branch: workspace.branch,
        outputDirectory: workspace.bundle,
      });
      return git.importCommits({
        url: repositoryUrl,
        bareDirectory: workspace.bare,
        bundle,
        branch: workspace.branch,
        startCommit,
        baseBranch: project.baseBranch,
        targetBranch: project.targetBranch,
        llmApiKey,
      });
    },

    async hasOnlyClosedPullRequests({ project, issue }, { branch }) {
      const pullRequests = await client.getPullRequests(project, { issueId: issue.id, branch });
      return pullRequests.length > 0 && !pullRequests.some(isOpen);
    },

    verify(request, workspace, commit) {
      return verify({
        ...containerFor('verify', request, workspace),
        command: request.project.verify,
        bareDirectory: workspace.bare,
        commit,
        timeoutMs: config.limits.verifyMinutes * MINUTE_MS,
      });
    },

    isCancelled,

    push(workspace) {
      return git.push({ bareDirectory: workspace.bare, branch: workspace.branch });
    },

    async openPullRequest({ project, issue, requester }, { branch }, submitted, verification, { isUnchanged }) {
      const texts = {
        summary: clean(submitted.title).replace(/[\n\u2028\u2029]+/g, ' '),
        description: clean(pullRequestDescription(submitted, verification, issue.issueKey)),
      };
      const open = (await client.getPullRequests(project, { issueId: issue.id, branch })).findLast(isOpen);
      if (!open) {
        const number = await client.createPullRequest(project, {
          ...texts, branch, issueId: issue.id, assigneeId: requester.id,
        });
        return { url: client.pullRequestUrl(project, number), change: 'created' };
      }
      const url = client.pullRequestUrl(project, open.number);
      if (isUnchanged) return { url, change: 'unchanged' };
      await client.updatePullRequest(project, open.number, texts);
      return { url, change: 'updated' };
    },

    async report(request, { log }, outcome) {
      const { issue, requester } = request;
      const hidden = outcome.kind === 'failure' ? { ...outcome, reason: clean(outcome.reason) } : outcome;
      const result = clean(commentFor(hidden));
      log.line(hidden.kind === 'failure' ? `結果: ${hidden.stage}で失敗しました\n${hidden.reason}` : `結果: ${result}`);
      const lateComments = KINDS_WITH_AGENT_REPLY.includes(outcome.kind) ? await countLateComments(request) : 0;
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
