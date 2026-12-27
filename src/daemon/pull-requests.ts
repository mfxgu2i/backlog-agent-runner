import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pullRequestsPath, type BacklogClient, type Comment } from './backlog.ts';
import type { ProjectConfig } from './config.ts';
import { commentTexts } from './materials.ts';

// 位置を表す4つの項目は、Backlog API のドキュメントに載っていない
export type PullRequestComment = Comment & {
  filePath?: string | null; position?: number | null; oldBlobId?: string | null; newBlobId?: string | null;
};

function commentedLine({ filePath, position, oldBlobId, newBlobId }: PullRequestComment): string {
  if (!position) return '';
  const lines = oldBlobId && newBlobId
    ? `git diff -U1000000 ${oldBlobId} ${newBlobId} | sed '1,/^@@/d'`
    : `git cat-file -p ${newBlobId ?? oldBlobId}`;
  return `ファイル \`${filePath}\` の、次のコマンドで表示される行へのコメント\n\n    ${lines} | sed -n ${position}p\n\n`;
}

export async function writePullRequests(directory: string, { client, project, issueId, branch }: {
  client: BacklogClient; project: ProjectConfig; issueId: number; branch: string;
}): Promise<void> {
  const texts: string[] = [];
  for (const { number, summary, description, status } of await client.getPullRequests(project, { issueId, branch })) {
    const comments = await client.getComments<PullRequestComment>(`${pullRequestsPath(project)}/${number}/comments`);
    texts.push(`# PR #${number}（${status.name}）\n`, `## 件名\n\n${summary}\n`, `## 説明\n\n${description}\n`);
    texts.push(...commentTexts(comments.map((comment) =>
      ({ ...comment, content: comment.content && commentedLine(comment) + comment.content }))));
  }
  await writeFile(join(directory, 'pull-requests.md'), texts.join('\n'));
}
