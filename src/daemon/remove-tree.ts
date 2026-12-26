import { execFile } from 'node:child_process';
import { lstat, rm } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const run = (command: string, args: string[]) => execFileAsync(command, args, { env: { PATH: process.env.PATH } });

export async function removeTree(path: string): Promise<void> {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!stats?.isDirectory()) return rm(path, { force: true });
  await run('chmod', ['-R', 'u+rwx', path]);
  await run('rm', ['-rf', path]);
}
