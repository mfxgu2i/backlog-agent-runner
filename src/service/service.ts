import { createReadStream } from 'node:fs';
import { appendFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { messageOf } from '../daemon/error-message.ts';
import { prepareImages } from '../daemon/images.ts';
import { acquireLock } from '../daemon/lock.ts';
import { tailOf } from '../daemon/output-text.ts';
import type { Settings } from '../daemon/settings.ts';
import { clearReady, readReady } from '../daemon/state-files.ts';
import type { ServiceManager } from './manager.ts';

type Print = (message: string) => void;

const READY_TIMEOUT_MS = 120_000;
const READY_INTERVAL_MS = 500;

const logDirectory = (dataDir: string) => join(dataDir, 'logs');
const serviceLog = (dataDir: string) => join(logDirectory(dataDir), 'service.log');

async function waitingAccount(manager: ServiceManager, dataDir: string): Promise<string | undefined> {
  const ready = await readReady(dataDir);
  return ready && ready.pid === await manager.runningPid() ? ready.account : undefined;
}

async function waitUntilReady(manager: ServiceManager, dataDir: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const account = await waitingAccount(manager, dataDir);
    if (account !== undefined) return account;
    await sleep(READY_INTERVAL_MS);
  }
  throw new Error(`${timeoutMs / 1000}秒待っても、常駐プロセスが依頼を待ち始めません`);
}

function assertNotStartedByHand(directory: string): void {
  const lock = acquireLock(directory);
  if (!lock) throw new Error('start が別に動いています。止めてから、もう一度 service install を実行してください');
  lock.release();
}

export async function installService({ settings, manager, command, path, readyTimeoutMs = READY_TIMEOUT_MS, print }: {
  settings: Settings; manager: ServiceManager; command: string[]; path: string; readyTimeoutMs?: number; print: Print;
}): Promise<void> {
  const { directory, config: { dataDir } } = settings;
  const logFile = serviceLog(dataDir);
  await manager.assertAvailable();
  await prepareImages(settings);
  await manager.unregister();
  assertNotStartedByHand(directory);

  await clearReady(dataDir);
  await mkdir(logDirectory(dataDir), { recursive: true });
  await appendFile(logFile, '');
  const { size: previousSize } = await stat(logFile);
  let account: string;
  try {
    await manager.register({ command, path, logFile });
    account = await waitUntilReady(manager, dataDir, readyTimeoutMs);
  } catch (error) {
    const cleanup = await manager.unregister().then(
      () => '常駐を止め、登録を消しました。',
      (failure: unknown) => `常駐を止めて登録を消すこともできませんでした: ${messageOf(failure)}\n`,
    );
    const log = await text(createReadStream(logFile, { start: previousSize }));
    throw new Error(
      `${messageOf(error)}\n${cleanup}ログ（${logFile}）の末尾は次のとおりです。\n${tailOf(log)}`,
      { cause: error },
    );
  }

  print([
    '常駐を登録し、依頼を待ち始めました。',
    `アカウント: ${account}`,
    `ログ: ${logFile}`,
    '止めるには、次のコマンドを実行してください。',
    '  backlog-agent-runner service uninstall',
  ].join('\n'));
  const advice = await manager.advice();
  if (advice) print(advice);
}

export async function printServiceStatus({ dataDir, manager, print }: {
  dataDir: string; manager: ServiceManager; print: Print;
}): Promise<void> {
  const describe = async () => {
    if (!await manager.isRegistered()) return '常駐は登録されていません。';
    const account = await waitingAccount(manager, dataDir);
    if (account === undefined) return '常駐は登録されていますが、動いていないか、起動に失敗しています。';
    return `常駐は動いています（アカウント: ${account}）。`;
  };
  print(`${await describe()}\nログ: ${serviceLog(dataDir)}`);
}

export async function uninstallService({ directory, manager, print }: {
  directory: string; manager: ServiceManager; print: Print;
}): Promise<void> {
  await manager.unregister();
  print(`常駐を止め、登録を消しました。設定とログは ${directory} に残しています。`);
}
