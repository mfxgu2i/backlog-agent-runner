import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { acquireLock } from '../../src/daemon/lock.ts';
import { loadSettings } from '../../src/daemon/settings.ts';
import { clearReady } from '../../src/daemon/state-files.ts';
import type { Logger } from '../../src/logger.ts';
import type { Registration, ServiceManager } from '../../src/service/manager.ts';
import { installService, printServiceStatus, uninstallService } from '../../src/service/service.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { failBuilds } from '../support/fake-docker.ts';
import { createFakeLogger } from '../support/fake-logger.ts';
import { AI } from '../support/fixtures.ts';
import { createServiceFixture, LLM_KEY } from '../support/service-fixture.ts';

class FakeManager implements ServiceManager {
  starts = 0;
  registration: Registration | undefined;
  note: string | undefined;
  #child: ChildProcess | undefined;

  async assertAvailable() {}
  async isRegistered() { return this.registration !== undefined; }
  async runningPid() { return this.#child?.pid; }
  async advice() { return this.note; }

  async register(registration: Registration) {
    this.registration = registration;
    this.#start(registration);
  }

  async unregister() {
    this.registration = undefined;
    const child = this.#child;
    if (!child) return;
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    await closed;
  }

  #start(registration: Registration) {
    if (this.registration !== registration) return;
    this.starts += 1;
    const log = openSync(registration.logFile, 'a');
    const [file, ...args] = registration.command;
    const child = spawn(file!, args, {
      env: { PATH: registration.path, HOME: process.env.HOME }, stdio: ['ignore', log, log],
    });
    closeSync(log);
    this.#child = child;
    child.on('close', (code) => {
      this.#child = undefined;
      if (code !== 0) setTimeout(() => this.#start(registration), 100);
    });
  }
}

let fixture: Awaited<ReturnType<typeof createServiceFixture>>;
let binDir: string;
let directory: string;
let dataDir: string;
let logFile: string;
let backlog: FakeBacklog;
let manager: FakeManager;
let messages: string[];
let logger: Logger;

const printed = () => messages.join('\n');

async function install({ readyTimeoutMs }: { readyTimeoutMs?: number } = {}): Promise<void> {
  await installService({
    settings: await loadSettings(directory, {}), manager, logger,
    command: fixture.command, path: process.env.PATH!,
    ...(readyTimeoutMs && { readyTimeoutMs }),
  });
}

async function status(): Promise<string> {
  messages.length = 0;
  await printServiceStatus({ dataDir, manager, logger });
  return printed();
}

beforeEach(async () => {
  fixture = await createServiceFixture();
  ({ binDir, directory, dataDir, logFile, backlog } = fixture);
  manager = new FakeManager();
  ({ logger, messages } = createFakeLogger());
});

afterEach(async () => {
  await manager.unregister();
  await fixture.remove();
});

test('依頼を待ち始めたら成功とし、アカウント、ログ、止め方を示す', async () => {
  await install();
  assert.match(printed(), new RegExp(AI.name));
  assert.ok(printed().includes(logFile), printed());
  assert.match(printed(), /backlog-agent-runner service uninstall/);
});

test('OS ごとの注意があれば、最後に示す', async () => {
  manager.note = 'ログアウトすると止まります';
  await install();
  assert.match(printed(), /ログアウトすると止まります$/);
});

test('1回異常終了しても、起動し直して待ち始めれば成功とする', async () => {
  backlog.failNext(500);
  await install();
  assert.equal(manager.starts, 2);
});

test('待ち始めなければ、ログの末尾を示して失敗し、登録を残さない', async () => {
  backlog.ai = undefined;
  await assert.rejects(install({ readyTimeoutMs: 4000 }), /404/);
  assert.equal(await manager.isRegistered(), false);
  assert.equal(await manager.runningPid(), undefined);
});

test('待ち始めず、登録も消せなければ、両方の理由とログの末尾を示す', async (t) => {
  backlog.ai = undefined;
  const register = manager.register.bind(manager);
  t.mock.method(manager, 'register', async (registration: Registration) => {
    await register(registration);
    t.mock.method(manager, 'unregister', async () => { throw new Error('消せない理由'); }, { times: 1 });
  });
  await assert.rejects(install({ readyTimeoutMs: 4000 }), (error: Error) =>
    ['4秒待っても', '消せない理由', '404'].every((reason) => error.message.includes(reason))
    && !error.message.includes('登録を解除しました'));
});

test('前に失敗したときのログは、今回の理由として示さない', async () => {
  await mkdir(join(dataDir, 'logs'), { recursive: true });
  await writeFile(logFile, '前回の理由\n');
  backlog.ai = undefined;
  await assert.rejects(install({ readyTimeoutMs: 4000 }), (error: Error) =>
    error.message.includes('404') && !error.message.includes('前回の理由'));
  assert.match(await readFile(logFile, 'utf8'), /^前回の理由\n/);
});

test('動いている常駐に重ねると、止まり終わってから登録し直す', async () => {
  await install();
  const first = await manager.runningPid();
  await install();
  assert.equal(manager.starts, 2);
  assert.notEqual(await manager.runningPid(), first);
});

test('手で起動した start が残っていれば、登録せずに、すぐに理由を示す', async () => {
  const lock = acquireLock(directory)!;
  try {
    await assert.rejects(install(), /start がすでに実行されています/);
    assert.equal(manager.starts, 0);
  } finally {
    lock.release();
  }
});

test('ビルドに失敗したら、動いている常駐を止めない', async () => {
  await install();
  const pid = await manager.runningPid();
  await failBuilds(binDir);
  await assert.rejects(install(), /ビルドに失敗しました/);
  assert.equal(await manager.runningPid(), pid);
});

test('API キーが、画面、ログ、登録の内容に出ない', async () => {
  await install();
  const everything = [printed(), await readFile(logFile, 'utf8'), JSON.stringify(manager.registration)].join('\n');
  assert.ok(!everything.includes(FakeBacklog.API_KEY) && !everything.includes(LLM_KEY));
});

test('状態を3つに分けて示し、ログの場所を添える', async () => {
  const none = await status();
  assert.match(none, /登録されていません/);
  await install();
  const running = await status();
  assert.match(running, /稼働中です/);
  await clearReady(dataDir);
  const failing = await status();
  assert.match(failing, /起動していないか、起動に失敗しています/);
  for (const each of [none, running, failing]) assert.ok(each.includes(logFile), each);
});

test('uninstall は、登録を消し、設定とログを残す', async () => {
  await install();
  await uninstallService({ directory, manager, logger });
  assert.equal(await manager.isRegistered(), false);
  assert.equal(await manager.runningPid(), undefined);
  assert.ok((await readdir(directory)).includes('config.yaml'));
  assert.ok((await readFile(logFile, 'utf8')).length > 0);
  assert.ok(messages.at(-1)!.includes(directory));
});
