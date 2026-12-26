import { isClosed, type BacklogClient, type User } from './backlog.ts';
import { messageOf } from './error-message.ts';
import { INTERRUPTED_COMMENT, INTERRUPTED_WITHOUT_REQUESTER_COMMENT } from './messages.ts';
import { findRequester } from './requester.ts';
import { clearCurrentIssue, currentIssueFile, readCurrentIssue } from './state-files.ts';

async function report(client: BacklogClient, ai: User, issueKey: string): Promise<boolean> {
  const issue = await client.getIssue(issueKey);
  if (issue.assignee?.id !== ai.id || isClosed(issue)) return false;
  const { requester } = await findRequester(client, issue, ai);
  await (requester
    ? client.commentAndAssign(issueKey, INTERRUPTED_COMMENT, requester.id)
    : client.commentAndAssign(issueKey, INTERRUPTED_WITHOUT_REQUESTER_COMMENT, null));
  return true;
}

export async function reportInterrupted({ client, ai, directory, log }: {
  client: BacklogClient; ai: User; directory: string; log(message: string): void;
}): Promise<void> {
  const issueKey = await readCurrentIssue(directory);
  if (issueKey === undefined) return;
  const reported = await report(client, ai, issueKey).catch((error: unknown) => {
    throw new Error(
      `${issueKey} の作業が途中で止まったことを報告できません: ${messageOf(error)}\n作業中だった課題の記録: ${currentIssueFile(directory)}`,
      { cause: error },
    );
  });
  if (reported) log(`${issueKey} の作業が途中で止まっていたので、課題に報告しました`);
  await clearCurrentIssue(directory);
}
