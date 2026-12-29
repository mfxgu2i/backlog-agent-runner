import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import type { RequestLog } from './request-log.ts';

const COMMAND_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MINUTES = 30;

const execFileAsync = promisify(execFile);
const runningCommands = new Set<ChildProcess>();

export function dockerEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key === 'PATH' || key === 'HOME' || key.startsWith('DOCKER_')),
  );
}

export async function docker(args: string[], env: Record<string, string> = {}): Promise<string> {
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

export const linesOf = (output: string) => output.split('\n').filter(Boolean);

export async function dockerIntoLog(args: string[], log: RequestLog): Promise<{ tail: string }> {
  const client = spawn('docker', args, { env: dockerEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
  const [output] = await Promise.all([log.output(client.stdout, client.stderr), once(client, 'close')]);
  return output;
}

export async function dockerBuild(args: string[]): Promise<void> {
  const child = spawn('docker', ['build', ...args], {
    env: dockerEnvironment(), stdio: ['ignore', process.stderr, process.stderr],
  });
  runningCommands.add(child);
  const timer = setTimeout(() => child.kill('SIGKILL'), BUILD_TIMEOUT_MINUTES * 60_000);
  try {
    const [code, signal] = await once(child, 'close');
    if (child.killed) throw new Error(`docker build が${BUILD_TIMEOUT_MINUTES}分たっても終わらないので止めました`);
    if (code !== 0) throw new Error(`docker build が失敗しました（${signal ?? `終了コード${code}`}）`);
  } finally {
    clearTimeout(timer);
    runningCommands.delete(child);
  }
}

export function killRunningCommands(): void {
  for (const command of runningCommands) command.kill('SIGKILL');
}
