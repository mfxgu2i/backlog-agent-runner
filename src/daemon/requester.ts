import type { BacklogClient, Comment, Issue, User } from './backlog.ts';

const findAssignment = (comments: Comment[], ai: User) => comments.findLast((comment) =>
  comment.changeLog.some((change) => change.field === 'assigner' && change.newValue === ai.name));

export function decideRequester({ issue, comments, ai, members }: {
  issue: Issue; comments: Comment[]; ai: User; members: User[];
}): User | undefined {
  const assignment = findAssignment(comments, ai);
  const requester = assignment ? assignment.createdUser : issue.createdUser;
  return members.find((member) => member.id === requester?.id && member.id !== ai.id);
}

export async function findRequester(
  client: BacklogClient, issue: Issue, ai: User,
): Promise<{ comments: Comment[]; requester: User | undefined; requestedAt: string }> {
  const comments = await client.getIssueComments(issue.issueKey);
  const members = await client.getProjectUsers(String(issue.projectId));
  return {
    comments,
    requester: decideRequester({ issue, comments, ai, members }),
    requestedAt: findAssignment(comments, ai)?.created ?? issue.created,
  };
}
