import { isClosed, type BacklogClient, type Issue, type User } from './backlog.ts';
import type { ProjectConfig } from './config.ts';
import { messageOf } from './error-message.ts';
import type { IssueRequest } from './process-issue.ts';
import { decideRequester } from './requester.ts';

export type Next = { kind: 'work'; request: IssueRequest } | { kind: 'noRequester'; issue: Issue };

export async function findNext(client: BacklogClient, { projects, ai }: {
  projects: { id: number; config: ProjectConfig }[]; ai: User;
}): Promise<Next | undefined> {
  const listed = await client.findOldestOpenIssue(projects.map((project) => project.id), ai.id);
  if (!listed) return undefined;
  const issue = await client.getIssue(listed.issueKey);
  if (issue.assignee?.id !== ai.id || isClosed(issue)) return undefined;
  const project = projects.find((each) => each.id === issue.projectId)?.config;
  if (!project) throw new Error(`${issue.issueKey} は、設定にないプロジェクトの課題です`);
  const comments = await client.getIssueComments(issue.issueKey);
  const members = await client.getProjectUsers(project.key);
  const requester = decideRequester({ issue, comments, ai, members });
  return requester
    ? { kind: 'work', request: { issue, comments, project, requester } }
    : { kind: 'noRequester', issue };
}

export async function runLoop(deps: {
  findNext(): Promise<Next | undefined>; work(request: IssueRequest): Promise<void>;
  releaseWithoutRequester(issue: Issue): Promise<void>; sleep(): Promise<void>; log(message: string): void;
}): Promise<never> {
  for (;;) {
    let next: Next | undefined;
    try {
      next = await deps.findNext();
    } catch (error) {
      deps.log(`依頼を探せませんでした: ${messageOf(error)}`);
      await deps.sleep();
      continue;
    }
    if (!next) await deps.sleep();
    else if (next.kind === 'work') await deps.work(next.request);
    else await deps.releaseWithoutRequester(next.issue);
  }
}
