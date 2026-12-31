import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { BacklogClient, Comment, TextFormat, User } from './backlog.ts';
import type { IssueRequest } from './process-issue.ts';

const MAX_FILE_NAME_BYTES = 255;
const textFormatNames: Record<TextFormat, string> = { markdown: 'Markdown', backlog: 'Backlog 記法' };

export function attachmentFileNames(attachments: { id: number; name: string }[]): string[] {
  const numbered = new Set<number>();
  while (true) {
    const names = attachments.map(({ id, name }) => safeFileName(name, numbered.has(id) ? `${id}-` : ''));
    const keys = names.map(comparisonKey);
    const unusable = attachments.filter(({ id }, index) => !numbered.has(id)
      && (['', '.', '..'].includes(names[index]!) || keys.filter((key) => key === keys[index]).length > 1));
    if (unusable.length === 0) return names;
    for (const { id } of unusable) numbered.add(id);
  }
}

// macOS のファイルシステムは、大文字と小文字や、濁点の表し方の違いを区別しない。
// 小文字にするだけでは、ß と ss のように同じとみなされる文字がそろわない
const comparisonKey = (name: string) => name.normalize('NFD').toLowerCase().toUpperCase().normalize('NFD');

function safeFileName(name: string, prefix: string): string {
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

export const localTime = (iso: string) => new Date(iso).toLocaleString('sv-SE', { timeZoneName: 'longOffset' });

export const commentTexts = (comments: Comment[]) => comments
  .filter((comment) => comment.content)
  .map(({ created, createdUser, content }) => `## ${localTime(created)} ${createdUser?.name ?? '（不明）'}\n\n${content}\n`);

const requestText = ({ requester, requestedAt, textFormat }: IssueRequest, ai: User, fileNames: string[]) => [
  `- ${requester.name} が、${localTime(requestedAt)} に依頼した`,
  `- あなたの Backlog での表示名は ${ai.name} で、この名前のコメントは、前の依頼であなたの側から送ったものである`,
  `- Backlog に送る文章は、${textFormatNames[textFormat]}で書く`,
  ...(fileNames.length > 0 ? ['- 添付ファイルは、`attachments/` に次の名前で置いてある'] : []),
  ...fileNames.map((name) => `  - ${name}`),
  '',
].join('\n');

export async function writeMaterials(directory: string, { request, ai, client }: {
  request: IssueRequest; ai: User; client: BacklogClient;
}): Promise<void> {
  const { issue, comments } = request;
  const fileNames = attachmentFileNames(issue.attachments);
  await writeFile(join(directory, 'request.md'), requestText(request, ai, fileNames));
  await writeFile(join(directory, 'issue.md'), `# ${issue.issueKey} ${issue.summary}\n\n${issue.description ?? ''}\n`);
  await writeFile(join(directory, 'comments.md'), commentTexts(comments).join('\n'));
  const attachmentDirectory = join(directory, 'attachments');
  await mkdir(attachmentDirectory);
  for (const [index, { id }] of issue.attachments.entries()) {
    const content = await client.downloadAttachment(issue.issueKey, id);
    await writeFile(join(attachmentDirectory, fileNames[index]!), content, { flag: 'wx' });
  }
}
