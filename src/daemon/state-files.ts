import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readIfExists, replaceFile } from './files.ts';

export type Ready = { pid: number; account: string };

const readyFile = (dataDir: string) => join(dataDir, 'ready.json');
export const currentIssueFile = (directory: string) => join(directory, 'current-issue');

export function writeReady(dataDir: string, account: string): Promise<void> {
  const ready: Ready = { pid: process.pid, account };
  return replaceFile(readyFile(dataDir), JSON.stringify(ready));
}

export async function readReady(dataDir: string): Promise<Ready | undefined> {
  const content = await readIfExists(readyFile(dataDir));
  return content === undefined ? undefined : JSON.parse(content) as Ready;
}

export function clearReady(dataDir: string): Promise<void> {
  return rm(readyFile(dataDir), { force: true });
}

export function writeCurrentIssue(directory: string, issueKey: string): Promise<void> {
  return replaceFile(currentIssueFile(directory), issueKey);
}

export function readCurrentIssue(directory: string): Promise<string | undefined> {
  return readIfExists(currentIssueFile(directory));
}

export function clearCurrentIssue(directory: string): Promise<void> {
  return rm(currentIssueFile(directory), { force: true });
}
