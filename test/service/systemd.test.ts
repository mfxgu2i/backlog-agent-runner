import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { until } from '../support/until.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const image = 'backlog-agent-runner-test-systemd';
const container = `${image}-${randomUUID()}`;

const inContainer = (...args: string[]) => run('docker', ['exec', container, ...args]);
const asRunner = (...args: string[]) =>
  run('docker', ['exec', '--user', 'runner', '--env', 'XDG_RUNTIME_DIR=/run/user/1500', container, ...args]);
const callManager = (method: string) => `import { systemdManager } from '/repo/src/service/systemd.ts';
console.log(await systemdManager().${method}());`;

describe('systemd', { timeout: 300_000 }, () => {
  before(async () => {
    await run('docker', ['build', '--tag', image, fileURLToPath(new URL('systemd', import.meta.url))]);
    await run('docker', [
      'run', '--detach', '--privileged', '--cgroupns', 'private', '--tmpfs', '/run', '--name', container,
      '--volume', `${root}:/repo:ro`, image,
    ]);
    await until(() => inContainer('systemctl', 'is-active', 'systemd-logind').then(() => true, () => false));
  });

  after(() => run('docker', ['rm', '--force', container]));

  test('ログインしていない、linger も有効でないユーザーでは、理由を示して失敗する', async () => {
    await assert.rejects(
      asRunner('node', '--input-type=module', '--eval', callManager('assertAvailable')),
      (error: any) => /systemd のユーザーサービスを使用できません[\s\S]*bus/.test(error.stderr),
    );
  });

  test('ログインしていて、linger が有効でなければ、ログアウトすると止まることを示す', async () => {
    const script = `node --input-type=module --eval "${callManager('advice')}"`;
    const { stdout } = await inContainer('su', '--login', 'runner', '--command', script);
    assert.match(stdout, /ログアウトするとサービスも停止します/);
    assert.match(stdout, /loginctl enable-linger/);
  });

  test('linger を有効にすると、登録、起動し直し、解除ができる', async (t) => {
    await inContainer('loginctl', 'enable-linger', 'runner');
    await until(() => asRunner('systemctl', '--user', 'show-environment').then(() => true, () => false));
    const { stdout } = await asRunner('node', '--test', '/repo/test/service/systemd/scenario.ts').catch((error) => {
      throw new Error(error.stdout, { cause: error });
    });
    t.diagnostic(stdout);
    assert.match(stdout, /pass 5\b/);
  });
});
