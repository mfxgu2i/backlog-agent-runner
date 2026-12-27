import type { AgentRequest, SubmitRequest } from '../shared/exchange.ts';
import type { Comment, Issue, TextFormat, User } from './backlog.ts';
import type { Config, ProjectConfig } from './config.ts';
import { ContainerNotRemovedError } from './container.ts';
import { messageOf } from './error-message.ts';
import type { RequestLog } from './request-log.ts';
import type { Verification } from './verify.ts';

export type IssueRequest = {
  issue: Issue; comments: Comment[]; project: ProjectConfig; requester: User; requestedAt: string; textFormat: TextFormat;
};
export type Workspace = {
  directory: string; repo: string; materials: string; requests: string; responses: string;
  bundle: string; bare: string; branch: string; log: RequestLog;
};
export type Origin = { repositoryUrl: string; startCommit: string };
export type Stage = '準備' | '作業' | '取り込み' | 'PR の確認' | '検証' | 'push' | 'PR の作成か更新';
export type PullRequestChange = 'created' | 'updated' | 'unchanged';
export type Outcome =
  | { kind: 'pullRequest'; url: string; change: PullRequestChange; report: string }
  | { kind: 'noChange'; hasClosedPullRequest: boolean; report: string }
  | { kind: 'question'; question: string }
  | { kind: 'cancelled' }
  | { kind: 'interrupted' }
  | { kind: 'failure'; stage: Stage; reason: string };
type AgentRun = {
  accepted: AgentRequest | undefined; exitCode: number | undefined; timedOut: boolean; cancelled: boolean;
};
export type Steps = {
  createWorkspace(request: IssueRequest): Workspace;
  announceStart(request: IssueRequest): Promise<void>;
  prepare(request: IssueRequest, workspace: Workspace): Promise<Origin>;
  runAgent(request: IssueRequest, workspace: Workspace): Promise<AgentRun>;
  importCommits(
    request: IssueRequest, workspace: Workspace, origin: Origin,
  ): Promise<{ commit: string; hasNewCommits: boolean }>;
  hasOnlyClosedPullRequests(request: IssueRequest, workspace: Workspace): Promise<boolean>;
  verify(request: IssueRequest, workspace: Workspace, commit: string): Promise<Verification>;
  isCancelled(request: IssueRequest): Promise<boolean>;
  push(workspace: Workspace): Promise<void>;
  openPullRequest(
    request: IssueRequest, workspace: Workspace, submitted: SubmitRequest['arguments'], verification: Verification,
    commits: { isUnchanged: boolean },
  ): Promise<{ url: string; change: PullRequestChange }>;
  report(request: IssueRequest, workspace: Workspace, outcome: Outcome): Promise<void>;
  discard(workspace: Workspace): Promise<void>;
};

const USAGE_LIMIT_EXIT_CODE = 10;

function reasonWithoutRequest({ exitCode, timedOut }: AgentRun, limits: Config['limits']): string {
  if (timedOut) return `作業の時間が上限の${limits.workMinutes}分を超えたので、止めました。`;
  if (exitCode === USAGE_LIMIT_EXIT_CODE) return `LLM の利用料が上限の${limits.usd}ドルに達しました。`;
  if (exitCode === 0) return 'エージェントが、結果を報告せずに作業を終えました。';
  return `エージェントの起動か実行に失敗しました（終了コード${exitCode}）。`;
}

function verificationFailure(
  { command, timedOut, outputTail }: Extract<Verification, { kind: 'failed' }>, limits: Config['limits'],
): string {
  const headline = timedOut
    ? `検証が時間の上限の${limits.verifyMinutes}分を超えたので、止めました。`
    : '検証に合格しませんでした。';
  return `${headline}\nコマンド: ${command}\n\n出力の末尾:\n${outputTail}`;
}

async function work(
  request: IssueRequest, workspace: Workspace, steps: Steps, limits: Config['limits'],
  enter: (stage: Stage) => void,
): Promise<Outcome> {
  enter('準備');
  await steps.announceStart(request);
  const origin = await steps.prepare(request, workspace);

  enter('作業');
  const run = await steps.runAgent(request, workspace);
  if (run.cancelled) return { kind: 'cancelled' };
  if (!run.accepted) return { kind: 'failure', stage: '作業', reason: reasonWithoutRequest(run, limits) };
  if (run.accepted.tool === 'ask') return { kind: 'question', question: run.accepted.arguments.question };
  const submitted = run.accepted.arguments;

  enter('取り込み');
  const { commit, hasNewCommits } = await steps.importCommits(request, workspace, origin);
  if (!hasNewCommits) return { kind: 'noChange', hasClosedPullRequest: false, report: submitted.report };

  const isUnchanged = commit === origin.startCommit;
  if (isUnchanged) {
    enter('PR の確認');
    if (await steps.hasOnlyClosedPullRequests(request, workspace)) {
      return { kind: 'noChange', hasClosedPullRequest: true, report: submitted.report };
    }
  }

  enter('検証');
  const verification = await steps.verify(request, workspace, commit);
  if (verification.kind === 'failed') {
    return { kind: 'failure', stage: '検証', reason: verificationFailure(verification, limits) };
  }

  enter('push');
  if (await steps.isCancelled(request)) return { kind: 'cancelled' };
  await steps.push(workspace);
  enter('PR の作成か更新');
  const { url, change } = await steps.openPullRequest(request, workspace, submitted, verification, { isUnchanged });
  return { kind: 'pullRequest', url, change, report: submitted.report };
}

export async function processIssue(
  request: IssueRequest, steps: Steps, limits: Config['limits'], stopping: AbortSignal,
): Promise<void> {
  const workspace = steps.createWorkspace(request);
  let stage: Stage = '準備';
  let outcome: Outcome;
  let leftover: ContainerNotRemovedError | undefined;
  try {
    outcome = await work(request, workspace, steps, limits, (entered) => {
      stopping.throwIfAborted();
      stage = entered;
      workspace.log.line(`${stage}: 開始`);
    });
  } catch (error) {
    if (error instanceof ContainerNotRemovedError) leftover = error;
    outcome = { kind: 'failure', stage, reason: messageOf(error) };
  }
  if (stopping.aborted && outcome.kind === 'failure') outcome = { kind: 'interrupted' };

  const discard = async () => {
    if (!leftover) await steps.discard(workspace);
  };
  try {
    await steps.report(request, workspace, outcome);
  } catch (reportError) {
    workspace.log.line(`報告できませんでした: ${messageOf(reportError)}`);
    await discard().catch((error: unknown) => console.error(error));
    throw reportError;
  }
  await discard();
  if (leftover) throw leftover;
}
