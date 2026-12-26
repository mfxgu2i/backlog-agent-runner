import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Comment, Issue } from './backlog.ts';

const MAX_FILE_NAME_BYTES = 255;

export function attachmentFileName({ id, name }: { id: number; name: string }): string {
  const prefix = `${id}-`;
  const safeName = name.replace(/[/\\\x00-\x1f\x7f]/g, '_');
  const room = MAX_FILE_NAME_BYTES - prefix.length;
  const extension = extname(safeName);
  const stemRoom = room - Buffer.byteLength(extension);
  if (stemRoom < 0) return prefix + truncate(safeName, room);
  return prefix + truncate(safeName.slice(0, safeName.length - extension.length), stemRoom) + extension;
}

function truncate(text: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    result += character;
  }
  return result;
}

export const commentTexts = (comments: Comment[]) => comments
  .filter((comment) => comment.content)
  .map(({ created, createdUser, content }) => `## ${created} ${createdUser?.name ?? '（不明）'}\n\n${content}\n`);

export async function writeMaterials(directory: string, { issue, comments, attachments }: {
  issue: Issue; comments: Comment[]; attachments: { fileName: string; content: Uint8Array }[];
}): Promise<void> {
  await writeFile(join(directory, 'issue.md'), `# ${issue.issueKey} ${issue.summary}\n\n${issue.description}\n`);
  await writeFile(join(directory, 'comments.md'), commentTexts(comments).join('\n'));
  const attachmentDirectory = join(directory, 'attachments');
  await mkdir(attachmentDirectory);
  for (const { fileName, content } of attachments) {
    await writeFile(join(attachmentDirectory, fileName), content);
  }
}
