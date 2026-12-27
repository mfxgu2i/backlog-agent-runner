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
import type { Logger } from '../logger.ts';
import type { ServiceManager } from './manager.ts';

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
  throw new Error(`${timeoutMs / 1000}秒待っても、サービスが依頼の受け付けを開始しませんでした`);
}

function assertNotStartedByHand(directory: string): void {
  const lock = acquireLock(directory);
  if (!lock) throw new Error('start がすでに実行されています。停止してから、もう一度 service install を実行してください');
  lock.release();
}

export async function installService({ settings, manager, command, path, readyTimeoutMs = READY_TIMEOUT_MS, logger }: {
  settings: Settings; manager: ServiceManager; command: string[]; path: string; readyTimeoutMs?: number; logger: Logger;
}): Promise<void> {
  const { directory, config: { dataDir } } = settings;
  const logFile = serviceLog(dataDir);
  await manager.assertAvailable();
  logger.info('image', 'イメージを準備しています...');
  await prepareImages(settings);
  await manager.unregister();
  assertNotStartedByHand(directory);

  await clearReady(dataDir);
  await mkdir(logDirectory(dataDir), { recursive: true });
  await appendFile(logFile, '');
  const { size: previousSize } = await stat(logFile);
  logger.info('service', 'サービスを登録し、起動の完了を待っています...');
  let account: string;
  try {
    await manager.register({ command, path, logFile });
    account = await waitUntilReady(manager, dataDir, readyTimeoutMs);
  } catch (error) {
    const cleanup = await manager.unregister().then(
      () => 'サービスを停止し、登録を解除しました。',
      (failure: unknown) => `サービスの停止と登録の解除もできませんでした: ${messageOf(failure)}\n`,
    );
    const log = await text(createReadStream(logFile, { start: previousSize }));
    throw new Error(
      `${messageOf(error)}\n${cleanup}ログ（${logFile}）の末尾は次のとおりです。\n${tailOf(log)}`,
      { cause: error },
    );
  }

  logger.success('service', 'サービスを登録し、依頼の受け付けを開始しました');
  logger.info('account', `エージェント用アカウント: ${account}`);
  logger.info('log', `ログファイル: ${logFile}`);
  logger.info('stop', '停止するには、次のコマンドを実行してください\n  backlog-agent-runner service uninstall');
  const advice = await manager.advice();
  if (advice) logger.warn('service', advice);
}

export async function printServiceStatus({ dataDir, manager, logger }: {
  dataDir: string; manager: ServiceManager; logger: Logger;
}): Promise<void> {
  const isRegistered = await manager.isRegistered();
  const account = isRegistered ? await waitingAccount(manager, dataDir) : undefined;
  if (!isRegistered) logger.info('service', 'サービスは登録されていません');
  else if (account === undefined) logger.warn('service', 'サービスは登録されていますが、起動していないか、起動に失敗しています');
  else logger.success('service', `サービスは稼働中です（エージェント用アカウント: ${account}）`);
  logger.info('log', `ログファイル: ${serviceLog(dataDir)}`);
}

export async function uninstallService({ directory, manager, logger }: {
  directory: string; manager: ServiceManager; logger: Logger;
}): Promise<void> {
  await manager.unregister();
  logger.success('service', `サービスを停止し、登録を解除しました。設定とログは ${directory} に残っています`);
}
