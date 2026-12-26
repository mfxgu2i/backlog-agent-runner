import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function git(directory: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', directory, ...args], {
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

export async function commitFile(directory: string, file: string, content: string | Buffer = file): Promise<string> {
  await writeFile(join(directory, file), content);
  await git(directory, 'add', file);
  await git(directory, 'commit', '-q', '-m', file);
  return git(directory, 'rev-parse', 'HEAD');
}

export async function createRemote(root: string, ...branches: string[]): Promise<string> {
  const seed = join(root, 'seed');
  const remote = join(root, 'remote.git');
  await git(root, 'init', '--quiet', '--initial-branch=main', seed);
  await git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  for (const branch of branches) await git(seed, 'branch', branch);
  await git(root, 'clone', '--quiet', '--bare', seed, remote);
  await git(remote, 'config', 'receive.autoGC', 'false');
  return remote;
}
