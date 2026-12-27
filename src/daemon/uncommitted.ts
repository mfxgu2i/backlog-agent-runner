import { runContainer, type ContainerOptions } from './container.ts';

const TIMEOUT_MINUTES = 5;
const SCRIPT = `cd /src/repo \
&& git -c core.quotePath=false --no-optional-locks status --porcelain && git branch --show-current`;
const CHANGE = /^[ MTADRCU?]{2} /;

export async function findUncommitted({ repository, branch, ...container }: {
  repository: string; branch: string;
} & Pick<ContainerOptions, 'name' | 'label' | 'image' | 'log'>): Promise<string | undefined> {
  const { exitCode, timedOut, outputTail } = await runContainer({
    ...container,
    command: ['sh', '-c', SCRIPT],
    mounts: [{ source: repository, target: '/src/repo', readOnly: true }],
    env: {},
    network: 'none',
    timeoutMs: TIMEOUT_MINUTES * 60_000,
  });
  if (timedOut) throw new Error(`コミットし忘れた変更を調べる処理が、${TIMEOUT_MINUTES}分たっても終わりません`);
  if (exitCode !== 0) throw new Error(`コミットし忘れた変更を調べられません: ${outputTail}`);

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
