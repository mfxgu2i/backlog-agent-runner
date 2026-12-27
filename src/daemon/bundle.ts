import { runContainer, type ContainerOptions } from './container.ts';

export const BUNDLE_FILE = 'commits.bundle';

const TIMEOUT_MINUTES = 5;
const SCRIPT = `cd /src/repo \
&& git -c core.quotePath=false --no-optional-locks status --porcelain && git branch --show-current \
&& if [ "$(git branch --show-current)" = "$BRANCH" ]; then git bundle create --quiet /out/${BUNDLE_FILE} "refs/heads/$BRANCH"; fi`;
const CHANGE = /^[ MTADRCU?]{2} /;

// エージェントが書き換えられる .git を、常駐マシンの Git で読むと、細工された設定やリンクに従ってしまう
export async function bundleOrFindProblem({ repository, branch, outputDirectory, ...container }: {
  repository: string; branch: string; outputDirectory: string;
} & Pick<ContainerOptions, 'name' | 'label' | 'image' | 'memoryGb' | 'log'>): Promise<string | undefined> {
  const { exitCode, timedOut, outputTail } = await runContainer({
    ...container,
    command: ['sh', '-c', SCRIPT],
    mounts: [
      { source: repository, target: '/src/repo', readOnly: true },
      { source: outputDirectory, target: '/out', readOnly: false },
    ],
    env: { BRANCH: branch },
    network: 'none',
    timeoutMs: TIMEOUT_MINUTES * 60_000,
  });
  if (timedOut) throw new Error(`作業のリポジトリからのコミットの取り出しが、${TIMEOUT_MINUTES}分たっても終わりません`);
  if (exitCode !== 0) throw new Error(`作業のリポジトリからコミットを取り出せません: ${outputTail}`);

  const lines = outputTail.split('\n');
  if (!lines.includes(branch)) {
    return `いまのブランチが ${branch} ではありません。変更を ${branch} にコミットし、そのブランチに切り替えてから、もう一度呼んでください。`;
  }
  const changes = lines.filter((line) => CHANGE.test(line));
  if (changes.length === 0) return undefined;
  return [
    'コミットしていない変更があります。必要なものはコミットし、不要なものは元に戻すか消してから、もう一度呼んでください。',
    ...changes,
  ].join('\n');
}
