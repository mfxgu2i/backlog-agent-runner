import { NO_VERIFICATION } from './config.ts';
import { runContainer, stripControlCharacters, type ContainerOptions } from './container.ts';

const TAIL_LINES = 40;
const TAIL_CHARACTERS = 3000;

const SCRIPT = `git clone --quiet --no-checkout /src/repo.git /tmp/verify \
&& cd /tmp/verify && git checkout --quiet "$VERIFY_COMMIT" && sh -c "$VERIFY_COMMAND"`;

export type Verification =
  | { kind: 'passed'; command: string }
  | { kind: 'skipped' }
  | { kind: 'failed'; command: string; timedOut: boolean; outputTail: string };

export const tailOf = (output: string) =>
  stripControlCharacters(output).trimEnd().split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARACTERS);

export async function verify({ command, bareDirectory, commit, ...container }: {
  command: string; bareDirectory: string; commit: string;
} & Pick<ContainerOptions, 'name' | 'label' | 'image' | 'timeoutMs' | 'log'>): Promise<Verification> {
  if (command === NO_VERIFICATION) return { kind: 'skipped' };
  const { exitCode, timedOut, outputTail } = await runContainer({
    ...container,
    command: ['sh', '-c', SCRIPT],
    mounts: [{ source: bareDirectory, target: '/src/repo.git', readOnly: true }],
    env: { VERIFY_COMMIT: commit, VERIFY_COMMAND: command },
    network: 'bridge',
  });
  if (exitCode === 0) return { kind: 'passed', command };
  return { kind: 'failed', command, timedOut, outputTail: tailOf(outputTail) };
}
