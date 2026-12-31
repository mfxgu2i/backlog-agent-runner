import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { parseConfig, type Config } from './config.ts';
import { readIfExists } from './files.ts';

export const CONFIG_FILE = 'config.yaml';
export const ENV_FILE = '.env';

export const workDirectory = (dataDir: string) => join(dataDir, 'work');
export const logDirectory = (dataDir: string) => join(dataDir, 'logs');

export type Settings = { directory: string; config: Config; backlogApiKey: string; llmApiKey: string };

export function assertNotRoot(): void {
  if (process.getuid!() === 0) throw new Error('root では実行できません。root 以外のユーザーで実行してください');
}

function requiredVariable(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new Error(`環境変数 ${name} が設定されていません`);
  if (value !== value.trim()) throw new Error(`環境変数 ${name} の前後に空白や改行が含まれています。取り除いてから起動してください`);
  return value;
}

export async function loadConfig(directory: string): Promise<Config> {
  const configPath = join(directory, CONFIG_FILE);
  const configText = await readIfExists(configPath);
  if (configText === undefined) {
    throw new Error(`設定ファイルが見つかりません: ${configPath}\nbacklog-agent-runner init で作成できます`);
  }
  return parseConfig(configText);
}

export async function loadSettings(directory: string, env: NodeJS.ProcessEnv): Promise<Settings> {
  const config = await loadConfig(directory);
  Object.assign(env, parseEnv(await readIfExists(join(directory, ENV_FILE)) ?? ''));
  return {
    directory,
    config,
    backlogApiKey: requiredVariable(env, 'BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY'),
    llmApiKey: requiredVariable(env, 'BACKLOG_AGENT_RUNNER_LLM_API_KEY'),
  };
}
