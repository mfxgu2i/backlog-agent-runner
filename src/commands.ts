import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { start } from './daemon/main.ts';
import { assertNotRoot, loadConfig, loadSettings } from './daemon/settings.ts';
import { init } from './init/init.ts';
import { terminalPrompter } from './init/prompter.ts';
import { createLogger, logger } from './logger.ts';
import { launchdManager } from './service/launchd.ts';
import { installService, printServiceStatus, uninstallService } from './service/service.ts';
import { systemdManager } from './service/systemd.ts';

const USAGE = `使い方:
  backlog-agent-runner init               対話形式で設定を作成する
  backlog-agent-runner start              依頼を受け付けて処理する
  backlog-agent-runner service install    OS のサービスに登録し、起動する
  backlog-agent-runner service status     サービスの状態を表示する
  backlog-agent-runner service uninstall  サービスを停止し、登録を解除する`;

const directory = () => join(homedir(), '.backlog-agent-runner');
const serviceManager = () => (process.platform === 'darwin' ? launchdManager() : systemdManager());
const output = createLogger('stdout');

function startCommand(): Promise<never> {
  logger.banner('起動しています...');
  return start({ directory: directory(), env: process.env });
}

function initFromTerminal(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('init は対話形式で設定を作成するため、ターミナルで実行してください');
  output.banner('設定を作成します');
  return init({ directory: directory(), prompter: terminalPrompter(process.stdin, process.stdout), logger: output });
}

async function installCommand(): Promise<void> {
  assertNotRoot();
  output.banner('サービスを登録します');
  const settings = await loadSettings(directory(), process.env);
  const command = [process.execPath, await realpath(process.argv[1]!), 'start'];
  return installService({ settings, manager: serviceManager(), command, path: process.env.PATH!, logger: output });
}

async function statusCommand(): Promise<void> {
  assertNotRoot();
  output.banner('サービスの状態を表示します');
  const { dataDir } = await loadConfig(directory());
  return printServiceStatus({ dataDir, manager: serviceManager(), logger: output });
}

async function uninstallCommand(): Promise<void> {
  assertNotRoot();
  output.banner('サービスを停止して登録を解除します');
  return uninstallService({ directory: directory(), manager: serviceManager(), logger: output });
}

export async function runCommand(args: string[]): Promise<void> {
  switch (args.join(' ')) {
    case 'init': return initFromTerminal();
    case 'start': return startCommand();
    case 'service install': return installCommand();
    case 'service status': return statusCommand();
    case 'service uninstall': return uninstallCommand();
    default:
      console.error(USAGE);
      process.exit(1);
  }
}
