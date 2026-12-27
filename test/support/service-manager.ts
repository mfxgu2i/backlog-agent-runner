import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { INTERRUPTED_COMMENT } from '../../src/daemon/messages.ts';
import { loadSettings } from '../../src/daemon/settings.ts';
import { readReady, writeCurrentIssue } from '../../src/daemon/state-files.ts';
import { RESTART_SECONDS, type Registration, type ServiceManager } from '../../src/service/manager.ts';
import { installService, uninstallService } from '../../src/service/service.ts';
import { createFakeLogger } from './fake-logger.ts';
import { AI, issue, requester } from './fixtures.ts';
import { createServiceFixture } from './service-fixture.ts';
import { until } from './until.ts';

const RESTART_WAIT_MS = (RESTART_SECONDS + 30) * 1000;

const job = `import { appendFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => {
  appendFileSync(process.argv[2], 'exited\\n');
  process.exit(0);
}, 3000));
setInterval(() => {}, 1000);
console.log('started');
`;

export function testServiceManager(managerOf: () => ServiceManager, directoryOf: () => string): void {
  let manager: ServiceManager;
  let registration: Registration;

  before(async () => {
    manager = managerOf();
    const script = join(directoryOf(), 'job.mjs');
    const logFile = join(directoryOf(), 'service.log');
    await writeFile(script, job);
    registration = { command: [process.execPath, script, logFile], path: process.env.PATH!, logFile };
  });

  const log = () => readFile(registration.logFile, 'utf8');
  const starts = async () => (await log()).split('started').length - 1;

  async function registerAndWait(): Promise<number> {
    await writeFile(registration.logFile, '');
    await manager.register(registration);
    await until(async () => (await starts()) === 1);
    return (await manager.runningPid())!;
  }

  test('登録すると動き、強制終了すると起動し直され、消すと止まり終わるまで待つ', async () => {
    await manager.assertAvailable();
    const first = await registerAndWait();
    assert.equal(await manager.isRegistered(), true);
    process.kill(first, 'SIGKILL');
    await until(async () => (await starts()) === 2, RESTART_WAIT_MS);
    assert.notEqual(await manager.runningPid(), first);

    await manager.unregister();
    assert.match(await log(), /exited\n$/);
    assert.equal(await manager.isRegistered(), false);
    assert.equal(await manager.runningPid(), undefined);
  });

  test('動いているものを消した直後に、もう一度登録できる', async () => {
    const first = await registerAndWait();
    await manager.unregister();
    assert.notEqual(await registerAndWait(), first);
    await manager.unregister();
  });

  test('本物の常駐プロセスが待ち始め、強制終了すると起動し直されて、途中で止まった課題を報告する', async (t) => {
    const { backlog, command, dataDir, directory, remove } = await createServiceFixture();
    t.after(remove);
    t.after(() => manager.unregister());
    const { logger, messages } = createFakeLogger();
    await installService({
      settings: await loadSettings(directory, {}), manager, command, path: process.env.PATH!, logger,
    });
    assert.ok(messages.join('\n').includes(AI.name));

    const first = (await manager.runningPid())!;
    const target = issue({ createdUser: requester });
    backlog.users = [AI, requester];
    backlog.issues = [target];
    await writeCurrentIssue(directory, target.issueKey);
    process.kill(first, 'SIGKILL');
    await until(async () => {
      const ready = await readReady(dataDir);
      return ready !== undefined && ready.pid !== first && ready.pid === await manager.runningPid();
    }, RESTART_WAIT_MS);
    assert.deepEqual(backlog.updates.map(({ comment }) => comment), [INTERRUPTED_COMMENT]);
    assert.equal(target.assignee?.id, requester.id);

    await uninstallService({ directory, manager, logger });
    assert.equal(await manager.isRegistered(), false);
  });

  test('登録がないときに消しても、失敗しない', () => manager.unregister());
}
