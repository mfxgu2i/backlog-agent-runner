import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { FakeBacklog } from './fake-backlog.ts';
import { installFakeDocker } from './fake-docker.ts';
import { createRemote } from './git.ts';

export const LLM_KEY = 'sk-test-service-0123456789';
const daemonScript = fileURLToPath(new URL('./daemon.ts', import.meta.url));

export async function createServiceFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'service-')));
  const binDir = join(root, 'bin');
  const directory = join(root, 'home');
  const dataDir = join(directory, 'data');
  for (const each of [binDir, directory, join(directory, 'site')]) await mkdir(each);
  await installFakeDocker(binDir);
  await writeFile(join(directory, 'config.yaml'), stringify({
    backlog: { host: 'example.backlog.jp' }, dataDir, pollSeconds: 60,
    limits: { workMinutes: 60, verifyMinutes: 15, usd: 5 },
    projects: {
      PROJ: {
        repository: 'website', baseBranch: 'main', targetBranch: 'main', dockerfile: 'site/Dockerfile', verify: 'none',
      },
    },
  }));
  await writeFile(join(directory, '.env'),
    `BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY=${FakeBacklog.API_KEY}\nBACKLOG_AGENT_RUNNER_LLM_API_KEY=${LLM_KEY}\n`);

  const backlog = await FakeBacklog.start();
  backlog.sshUrl = await createRemote(root);

  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  return {
    binDir, directory, dataDir, backlog,
    logFile: join(dataDir, 'logs', 'service.log'),
    command: [process.execPath, daemonScript, directory, backlog.url],
    async remove(): Promise<void> {
      process.env.PATH = originalPath;
      await backlog.close();
      await removeTree(root);
    },
  };
}
