import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { promisify, stripVTControlCharacters } from 'node:util';
import { messageOf } from './error-message.ts';
import type { RequestLog } from './request-log.ts';

const COMMAND_TIMEOUT_MS = 60_000;
const BEING_REMOVED = /^(.*removal of container \S+ is already in progress\n?)+$/;

const execFileAsync = promisify(execFile);
const runningCommands = new Set<ChildProcess>();

export class ContainerNotRemovedError extends Error {}

export type ContainerOptions = {
  name: string; label: string; image: string; command: string[];
  mounts: { source: string; target: string; readOnly: boolean }[];
  env: Record<string, string>; network: 'bridge' | 'none'; timeoutMs: number; log: RequestLog;
};
export type ContainerResult = { exitCode: number | undefined; timedOut: boolean; outputTail: string };

export const stripControlCharacters = (text: string) =>
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function dockerEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key === 'PATH' || key === 'HOME' || key.startsWith('DOCKER_')),
  );
}

async function docker(args: string[], env: Record<string, string> = {}): Promise<string> {
  const running = execFileAsync('docker', args, {
    env: { ...dockerEnvironment(), ...env }, timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  runningCommands.add(running.child);
  try {
    return (await running).stdout.trim();
  } catch (error) {
    const { killed, stderr, message } = error as Error & { killed?: boolean; stderr?: string };
    const reason = killed ? `${COMMAND_TIMEOUT_MS / 1000}秒待っても終わりません` : stderr?.trim() || message;
    throw new Error(`docker ${args[0]} に失敗しました: ${reason}`, { cause: error });
  } finally {
    runningCommands.delete(running.child);
  }
}

function createArguments({ name, label, image, command, mounts, env, network }: ContainerOptions): string[] {
  return [
    'create', '--init', '--pull', 'never', '--name', name, '--label', label, '--network', network,
    '--user', `${process.getuid!()}:${process.getgid!()}`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...mounts.flatMap(({ source, target, readOnly }) => [
      '--mount', `type=bind,source=${source},target=${target}${readOnly ? ',readonly' : ''}`,
    ]),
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
  await docker(['version']);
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
  for (const command of runningCommands) command.kill('SIGKILL');
  const ids = linesOf(execFileSync('docker', listArguments(label), options));
  if (ids.length === 0) return;
  try {
    execFileSync('docker', ['rm', '--force', ...ids], options);
  } catch (error) {
    if (!BEING_REMOVED.test(String((error as { stderr?: unknown }).stderr))) throw error;
  }
}
