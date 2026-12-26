import type { Comment, Issue, User } from './backlog.ts';

export function decideRequester({ issue, comments, ai, members }: {
  issue: Issue; comments: Comment[]; ai: User; members: User[];
}): User | undefined {
  const assignment = comments.findLast((comment) =>
    comment.changeLog.some((change) => change.field === 'assigner' && change.newValue === ai.name));
  const requester = assignment ? assignment.createdUser : issue.createdUser;
  return members.find((member) => member.id === requester?.id && member.id !== ai.id);
}
