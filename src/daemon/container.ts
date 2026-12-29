import { execFileSync, spawn } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { docker, dockerEnvironment, killRunningCommands } from './docker.ts';
import { messageOf } from './error-message.ts';
import type { RequestLog } from './request-log.ts';

const MAX_PROCESSES = 4096;
const MINIMUM_DOCKER_VERSION = 28;
const BEING_REMOVED = /^(.*removal of container \S+ is already in progress\n?)+$/;

export class ContainerNotRemovedError extends Error {}

export type ContainerOptions = {
  name: string; label: string; image: string; command: string[];
  mounts: { source: string; target: string; readOnly: boolean }[];
  env: Record<string, string>; network: 'bridge' | 'none'; memoryGb: number;
  timeoutMs: number; log: RequestLog;
};
export type ContainerResult = { exitCode: number | undefined; timedOut: boolean; outputTail: string };

function createArguments({ name, label, image, command, mounts, env, network, memoryGb }: ContainerOptions): string[] {
  return [
    'create', '--init', '--pull', 'never', '--name', name, '--label', label, '--network', network,
    '--user', `${process.getuid!()}:${process.getgid!()}`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', `${memoryGb}g`, '--pids-limit', `${MAX_PROCESSES}`,
    ...mounts.flatMap(({ source, target, readOnly }) => [
      '--mount', `type=bind,source=${source},target=${target}${readOnly ? ',readonly' : ''}`,
    ]),
    '--env', `TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    ...Object.keys(env).flatMap((key) => ['--env', key]),
    image, ...command,
  ];
}

async function startAndLog({ name, log }: ContainerOptions): Promise<string> {
  const client = spawn('docker', ['start', '--attach', name], {
    env: dockerEnvironment(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [{ tail }] = await Promise.all([log.output(client.stdout, client.stderr), once(client, 'close')]);
  return tail;
}

async function exitCodeOf(name: string): Promise<number> {
  const state = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', name])) as {
    Status: string; ExitCode: number; Error: string;
  };
  if (state.Status !== 'exited' || state.Error) {
    throw new Error(`コンテナが最後まで動きませんでした（${state.Status}）: ${state.Error}`);
  }
  return state.ExitCode;
}

async function runUntilEnd(options: ContainerOptions, interrupted: Promise<{ timedOut: boolean }>) {
  await docker(createArguments(options), options.env);
  const output = startAndLog(options);
  const interruption = await Promise.race([output.then(() => undefined), interrupted]);
  if (interruption) return { exitCode: undefined, ...interruption, output };
  return { exitCode: await exitCodeOf(options.name), timedOut: false, output };
}

export async function runContainer(options: ContainerOptions, stopSignal?: AbortSignal): Promise<ContainerResult> {
  const { name, timeoutMs } = options;
  const interrupted = Promise.withResolvers<{ timedOut: boolean }>();
  const timer = setTimeout(() => interrupted.resolve({ timedOut: true }), timeoutMs);
  if (stopSignal) addAbortListener(stopSignal, () => interrupted.resolve({ timedOut: false }));

  const [ended] = await Promise.allSettled([runUntilEnd(options, interrupted.promise)]);
  clearTimeout(timer);
  await docker(['rm', '--force', name]).catch((error: unknown) => {
    const original = ended.status === 'rejected' ? `\n元の原因: ${messageOf(ended.reason)}` : '';
    throw new ContainerNotRemovedError(`コンテナ ${name} を消せません: ${messageOf(error)}${original}`, { cause: error });
  });
  if (ended.status === 'rejected') throw ended.reason;
  const { exitCode, timedOut, output } = ended.value;
  return { exitCode, timedOut, outputTail: await output };
}

export async function checkDocker(): Promise<void> {
  const version = await docker(['version', '--format', '{{.Server.Version}}']);
  if (!(Number.parseInt(version, 10) >= MINIMUM_DOCKER_VERSION)) {
    throw new Error(`Docker ${MINIMUM_DOCKER_VERSION}.0 以降が必要です（現在は ${version}）`);
  }
}

const listArguments = (label: string) => ['ps', '--all', '--quiet', '--filter', `label=${label}`];
const linesOf = (output: string) => output.split('\n').filter(Boolean);

export async function removeLeftoverContainers(label: string): Promise<void> {
  const ids = linesOf(await docker(listArguments(label)));
  if (ids.length > 0) await docker(['rm', '--force', ...ids]);
}

export function removeContainersBeforeExit(label: string, timeoutMs = 30_000): void {
  const options = {
    env: dockerEnvironment(), encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL',
    detached: true,
  } as const;
  killRunningCommands();
  const ids = linesOf(execFileSync('docker', listArguments(label), options));
  if (ids.length === 0) return;
  try {
    execFileSync('docker', ['rm', '--force', ...ids], options);
  } catch (error) {
    if (!BEING_REMOVED.test(String((error as { stderr?: unknown }).stderr))) throw error;
  }
}
