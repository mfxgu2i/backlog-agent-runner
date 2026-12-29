import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import type { ContainerOptions } from '../../src/daemon/container.ts';
import { baseImage, buildBaseImage } from '../../src/daemon/images.ts';
import { runContainerBehindProxy, type ProxySettings } from '../../src/daemon/proxy.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { until } from '../support/until.ts';

const execFileAsync = promisify(execFile);
const docker = async (...args: string[]) => (await execFileAsync('docker', args)).stdout.trim();
const node = (script: string) => ['node', '--input-type=module', '--eval', script];

const fetchScript = (...urls: string[]) => node(`
for (const url of ${JSON.stringify(urls)}) {
  console.log(await fetch(url).then(({ status }) => status, ({ cause }) => cause.message));
}`);
const connectScript = (targets: { host: string; port: number }[]) => node(`
import { connect } from 'node:net';
const results = await Promise.all(${JSON.stringify(targets)}.map((target) => new Promise((resolve) => {
  const socket = connect({ ...target, timeout: 5000 }, () => resolve('接続できた'));
  socket.on('error', ({ code }) => resolve(code)).on('timeout', () => resolve('応答なし')).unref();
})));
console.log(JSON.stringify(results));
process.exit();`);

let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'proxy-test-'));
});
after(() => rm(directory, { recursive: true }));

function prepare(command: string[], overrides: Partial<ContainerOptions> = {}, proxy: Partial<ProxySettings> = {}) {
  const name = `proxy-test-${randomUUID()}`;
  const logPath = join(directory, `${name}.log`);
  return {
    name,
    logged: () => readFile(logPath, 'utf8').catch(() => ''),
    run: (stopSignal?: AbortSignal) => runContainerBehindProxy({
      name, label: name, image: baseImage, command, mounts: [], env: {}, memoryGb: 1, timeoutMs: 60_000,
      log: new RequestLog(logPath, 'sk-test-0123456789'),
      proxy: { image: baseImage, allowedHosts: [], ...proxy }, ...overrides,
    }, stopSignal),
  };
}

async function assertNothingLeft(label: string): Promise<void> {
  assert.equal(await docker('ps', '--all', '--quiet', '--filter', `label=${label}`), '');
  assert.equal(await docker('network', 'ls', '--quiet', '--filter', `label=${label}`), '');
}

describe('プロキシの内側でのコンテナの実行', { concurrency: true, timeout: 300_000 }, () => {
  before(buildBaseImage);

  test('npm の取得元には接続でき、ほかは断られ、どちらもログに残る', async () => {
    const { run, logged, name } = prepare(fetchScript('https://registry.npmjs.org/-/ping', 'https://example.com'));
    const { exitCode, outputTail } = await run();
    assert.equal(exitCode, 0);
    assert.match(outputTail, /^200\n\D.*\n$/);
    assert.match(await logged(), /^\S+Z 通信 許可 registry\.npmjs\.org:443$/m);
    assert.match(await logged(), /^\S+Z 通信 拒否 example\.com:443$/m);
    await assertNothingLeft(name);
  });

  test('allowedHosts に加えた通信先に接続できる', async () => {
    const { outputTail } = await prepare(fetchScript('https://example.com'), {}, { allowedHosts: ['example.com'] }).run();
    assert.equal(outputTail, '200\n');
  });

  test('プロキシを使わずには、どこにも接続できない', async (t) => {
    const server = createServer((socket) => socket.destroy()).listen(0, '0.0.0.0');
    await once(server, 'listening');
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const local = Object.values(networkInterfaces()).flat().find((each) => each?.family === 'IPv4' && !each.internal);
    assert.ok(local, 'ローカルネットワークにつながっていません');
    const gateway = await docker('network', 'inspect', '--format', '{{(index .IPAM.Config 0).Gateway}}', 'bridge');
    const hosts = [{ host: 'host.docker.internal', port }, { host: local.address, port }];

    const direct = await docker('run', '--rm', '--add-host', 'host.docker.internal:host-gateway', baseImage, ...connectScript(hosts));
    assert.deepEqual(JSON.parse(direct), ['接続できた', '接続できた']);

    const command = connectScript([{ host: '1.1.1.1', port: 443 }, { host: gateway, port: 80 }, ...hosts]);
    const unset = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY'].flatMap((name) => ['-u', name]);
    const { outputTail } = await prepare(['env', ...unset, ...command]).run();
    assert.deepEqual(JSON.parse(outputTail), ['ENETUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENETUNREACH']);
  });

  for (const [title, llmApiKey, expected] of [
    ['渡すと、中継に接続できる', 'sk-test-0123456789', '接続できた'], ['渡さないと、中継に接続できない', undefined, 'ECONNREFUSED'],
  ] as const) {
    test(`API キーを${title}`, async () => {
      const { outputTail } = await prepare(connectScript([{ host: 'proxy', port: 3129 }]), {}, { llmApiKey }).run();
      assert.deepEqual(JSON.parse(outputTail), [expected]);
    });
  }

  test('プロキシも、権限を外し、メモリの上限を付け、フォルダを見せずに動かす', async () => {
    const { name, run, logged } = prepare(['sh', '-c', 'echo started; sleep 60']);
    const controller = new AbortController();
    const running = run(controller.signal);
    try {
      await until(async () => (await logged()).includes('started'));
      const [container] = JSON.parse(await docker('inspect', `${name}-proxy`));
      assert.equal(container.Config.User, `${process.getuid!()}:${process.getgid!()}`);
      assert.deepEqual(container.HostConfig.CapDrop, ['ALL']);
      assert.deepEqual(container.HostConfig.SecurityOpt, ['no-new-privileges']);
      assert.equal(container.HostConfig.Privileged, false);
      assert.equal(container.HostConfig.Memory, 512 * 1024 ** 2);
      assert.deepEqual(container.Mounts, []);
    } finally {
      controller.abort();
      await running;
    }
    await assertNothingLeft(name);
  });

  test('時間切れになっても、コンテナとネットワークを残さない', async () => {
    const { name, run } = prepare(['sleep', '60'], { timeoutMs: 1000 });
    assert.equal((await run()).timedOut, true);
    await assertNothingLeft(name);
  });

  test('用意の前に合図が届いていても、コンテナとネットワークを残さない', async () => {
    const { name, run } = prepare(['sleep', '60']);
    const { exitCode, timedOut } = await run(AbortSignal.abort());
    assert.deepEqual({ exitCode, timedOut }, { exitCode: undefined, timedOut: false });
    await assertNothingLeft(name);
  });
});
