import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../../src/daemon/lock.ts';

const lockModule = fileURLToPath(new URL('../../src/daemon/lock.ts', import.meta.url));

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function startHolder(t: TestContext, directory: string): Promise<ChildProcess> {
  const script = `import { setTimeout as sleep } from 'node:timers/promises';
    import { acquireLock } from ${JSON.stringify(lockModule)};
    if (!acquireLock(${JSON.stringify(directory)})) process.exit(1);
    for (let count = 0; count < 5; count += 1) { globalThis.gc(); await sleep(10); }
    console.log('locked');
    setInterval(() => {}, 1000);`;
  const holder = spawn(process.execPath, ['--expose-gc', '--input-type=module', '--eval', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout!, 'data');
  return holder;
}

test('別のプロセスが持っているあいだは取れず、強制終了されたら取れる', async (t) => {
  const directory = await temporaryDirectory(t);
  const holder = await startHolder(t, directory);
  assert.equal(acquireLock(directory), undefined);

  holder.kill('SIGKILL');
  await once(holder, 'close');
  const lock = acquireLock(directory);
  assert.ok(lock);
  lock.release();
});

test('放したあとは、もう一度取れる', async (t) => {
  const directory = await temporaryDirectory(t);
  acquireLock(directory)!.release();
  const lock = acquireLock(directory);
  assert.ok(lock);
  lock.release();
});

test('使用中とは違う理由で取れなければ、失敗する', async (t) => {
  const directory = await temporaryDirectory(t);
  assert.throws(() => acquireLock(join(directory, 'none')), /unable to open/);
});
