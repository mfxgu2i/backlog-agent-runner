import { NO_VERIFICATION } from './config.ts';
import { tailOf } from './output-text.ts';
import { runContainerBehindProxy, type ProxiedContainerOptions } from './proxy.ts';

const SCRIPT = `git clone --quiet --no-checkout /src/repo.git /tmp/verify \
&& cd /tmp/verify && git checkout --quiet "$VERIFY_COMMIT" && sh -c "$VERIFY_COMMAND"`;

export type Verification =
  | { kind: 'passed' }
  | { kind: 'skipped' }
  | { kind: 'failed'; command: string; timedOut: boolean; outputTail: string };

export async function verify({ command, bareDirectory, commit, ...container }: {
  command: string; bareDirectory: string; commit: string;
} & Pick<ProxiedContainerOptions, 'name' | 'label' | 'image' | 'memoryGb' | 'timeoutMs' | 'log' | 'proxy'>): Promise<Verification> {
  if (command === NO_VERIFICATION) return { kind: 'skipped' };
  const { exitCode, timedOut, outputTail } = await runContainerBehindProxy({
    ...container,
    command: ['sh', '-c', SCRIPT],
    mounts: [{ source: bareDirectory, target: '/src/repo.git', readOnly: true }],
    env: { VERIFY_COMMIT: commit, VERIFY_COMMAND: command },
  });
  if (exitCode === 0) return { kind: 'passed' };
  return { kind: 'failed', command, timedOut, outputTail: tailOf(outputTail) };
}
