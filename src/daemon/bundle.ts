import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runContainer, type ContainerOptions } from './container.ts';

const TIMEOUT_MINUTES = 5;
const FILE_NAME = 'commits.bundle';

// エージェントが書き換えられる .git を、常駐マシンの Git で読むと、細工された設定やリンクに従ってしまう
export async function bundleCommits({ repository, branch, outputDirectory, ...container }: {
  repository: string; branch: string; outputDirectory: string;
} & Pick<ContainerOptions, 'name' | 'label' | 'image' | 'log'>): Promise<string> {
  await mkdir(outputDirectory);
  const { exitCode, timedOut, outputTail } = await runContainer({
    ...container,
    command: ['git', '-C', '/src/repo', 'bundle', 'create', `/out/${FILE_NAME}`, `refs/heads/${branch}`],
    mounts: [
      { source: repository, target: '/src/repo', readOnly: true },
      { source: outputDirectory, target: '/out', readOnly: false },
    ],
    env: {},
    network: 'none',
    timeoutMs: TIMEOUT_MINUTES * 60_000,
  });
  if (timedOut) throw new Error(`作業のリポジトリからのコミットの取り出しが、${TIMEOUT_MINUTES}分たっても終わりません`);
  if (exitCode !== 0) throw new Error(`作業のリポジトリからコミットを取り出せません: ${outputTail}`);
  return join(outputDirectory, FILE_NAME);
}
