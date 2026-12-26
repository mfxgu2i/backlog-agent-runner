import { readFile, rename, writeFile } from 'node:fs/promises';

export function ifExists<T>(operation: Promise<T>): Promise<T | undefined> {
  return operation.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export const readIfExists = (path: string) => ifExists(readFile(path, 'utf8'));

export async function replaceFile(path: string, content: string): Promise<void> {
  await writeFile(`${path}.tmp`, content, { flush: true });
  await rename(`${path}.tmp`, path);
}
