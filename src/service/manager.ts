import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const SERVICE_NAME = 'backlog-agent-runner';
export const RESTART_SECONDS = 10;
export const STOP_TIMEOUT_SECONDS = 90;

export type Registration = { command: string[]; path: string; logFile: string };
export type ServiceManager = {
  assertAvailable(): Promise<void>;
  isRegistered(): Promise<boolean>;
  runningPid(): Promise<number | undefined>;
  register(registration: Registration): Promise<void>;
  unregister(): Promise<void>;
  advice(): Promise<string | undefined>;
};

export type CommandResult = { code: number; stdout: string; stderr: string };

const execFileAsync = promisify(execFile);

export async function execute(file: string, args: string[], variables: string[]): Promise<CommandResult> {
  const env = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
  try {
    return { code: 0, ...await execFileAsync(file, args, { env }) };
  } catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof code !== 'number') throw error;
    return { code, stdout, stderr };
  }
}

export function commandError(command: string, { code, stdout, stderr }: CommandResult): Error {
  return new Error(`${command} に失敗しました（終了コード${code}）: ${(stderr || stdout).trim()}`);
}
