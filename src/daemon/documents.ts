import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentNode } from './backlog.ts';

export const UNTITLED = '（題名なし）';

export const documentIdsOf = (documents: DocumentNode[]): string[] =>
  documents.flatMap(({ id, children = [] }) => [id, ...documentIdsOf(children)]);

const indexLines = (documents: DocumentNode[], indent = ''): string[] =>
  documents.flatMap(({ id, name, children = [] }) =>
    [`${indent}- ${id} ${name || UNTITLED}`, ...indexLines(children, `${indent}  `)]);

export async function writeDocumentIndex(directory: string, documents: DocumentNode[]): Promise<void> {
  const body = indexLines(documents).join('\n') || 'ドキュメントはありません。';
  await writeFile(join(directory, 'documents.md'), `# ドキュメントの一覧\n\n${body}\n`);
}
