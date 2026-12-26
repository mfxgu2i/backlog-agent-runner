import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, test } from 'node:test';
import type { Registration, ServiceManager } from '../../src/service/manager.ts';
import { until } from './until.ts';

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
    await until(async () => (await starts()) === 2);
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

  test('登録がないときに消しても、失敗しない', () => manager.unregister());
}
