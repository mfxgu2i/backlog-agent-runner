import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildBaseImage } from '../../src/daemon/images.ts';
import { runOnBridge, startProxyWithUpstream } from '../support/upstream.ts';
import { until } from '../support/until.ts';

const KEY = 'sk-ant-test_KEY-1';
const TIME = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`;

const helpers = `
import { request } from 'node:http';
import { connect as connectTo } from 'node:net';
import { connect as connectTls } from 'node:tls';
const exchange = (port, text, host = 'proxy') => new Promise((resolve, reject) => {
  let received = '';
  const socket = connectTo(port, host, () => socket.write(text));
  socket.setTimeout(10_000, () => socket.destroy(new Error('応答がありません')));
  socket.on('data', (data) => {
    received += data;
    if (text.startsWith('CONNECT')) socket.destroy();
  });
  socket.on('close', () => resolve(received)).on('error', reject);
});
const statusOf = (response) => Number(response.split(' ')[1]);
const connect = async (target) => statusOf(await exchange(3128, \`CONNECT \${target} HTTP/1.1\\r\\nHost: \${target}\\r\\n\\r\\n\`));
const getThroughTunnel = (target, servername) => new Promise((resolve, reject) => {
  const socket = connectTo(3128, 'proxy', () => socket.write(\`CONNECT \${target} HTTP/1.1\\r\\nHost: \${target}\\r\\n\\r\\n\`));
  socket.on('error', reject).once('data', () => {
    let received = '';
    const tls = connectTls({ socket, servername, rejectUnauthorized: false }, () =>
      tls.write(\`GET /inside HTTP/1.1\\r\\nHost: \${servername}\\r\\nConnection: close\\r\\n\\r\\n\`));
    tls.on('data', (data) => { received += data; }).on('error', () => {}).on('close', () => resolve(received));
  });
});
const get = (port, url, host = new URL(url).host) => exchange(port, \`GET \${url} HTTP/1.1\\r\\nHost: \${host}\\r\\nConnection: close\\r\\n\\r\\n\`);
const refusal = (port, host) => exchange(port, '', host).then(() => '接続できた', (error) => error.code);
const relay = (path, { method = 'POST', headers = {}, body = '{}' } = {}) => new Promise((resolve, reject) => {
  const startedAt = Date.now();
  request({ host: 'proxy', port: 3129, path, method, headers }, async (response) => {
    const parts = [];
    for await (const part of response) parts.push({ text: part.toString(), at: Date.now() - startedAt });
    resolve({ status: response.statusCode, headers: response.headers, parts, body: parts.map(({ text }) => text).join('') });
  }).on('error', reject).end(body);
});
const print = (value) => console.log(JSON.stringify(value));
`;

type Proxy = Awaited<ReturnType<typeof startProxyWithUpstream>>;
const evaluate = async (proxy: Proxy, expression: string) =>
  JSON.parse(await proxy.runClient(`${helpers}\nprint(await (${expression}));`));

describe('ベースイメージのプロキシ', { concurrency: true, timeout: 300_000 }, () => {
  before(buildBaseImage);

  test('通信先を判定する', async (t) => {
    const proxy = await startProxyWithUpstream(t, {
      allowedHosts: ['registry.npmjs.org', 'mixed.test', 'mapped.test', 'ula.test', 'private.test', 'azure.test'], llmApiKey: KEY,
    });
    for (const target of [
      'unlisted-secret.test:443', 'sub.registry.npmjs.org:443', 'api.anthropic.com:443', 'registry.npmjs.org:22',
      'registry.npmjs.org:80',
      'mixed.test:443', 'mapped.test:443', 'ula.test:443', 'private.test:443', 'azure.test:443',
      '93.184.215.14:443', '[::1]:443', '[::ffff:10.0.0.5]:443',
    ]) {
      await t.test(`${target} への接続を断る`, async () => {
        assert.equal(await evaluate(proxy, `connect('${target}')`), 403);
      });
    }

    await t.test('一覧にない名前は、解決しない', async () => {
      const asked = await proxy.upstreamLog();
      assert.match(asked, /DNS 1 mixed\.test/);
      assert.doesNotMatch(asked, /unlisted-secret/);
    });

    await t.test('URL のパスは、ログに書かない', async () => {
      assert.equal(await evaluate(proxy, `get(3128, 'http://unlisted.test/path?token=secret').then(statusOf)`), 403);
      await until(async () => (await proxy.proxyLog()).includes('unlisted.test'));
      const log = await proxy.proxyLog();
      assert.match(log, new RegExp(`^${TIME} 通信 拒否 unlisted\\.test:80$`, 'm'));
      assert.doesNotMatch(log, /path|secret\b(?!\.test)/);
    });
  });

  test('許可した通信先に、本物の DNS で接続できる', async (t) => {
    const proxy = await startProxyWithUpstream(t, { allowedHosts: ['registry.npmjs.org'], usesRealDns: true });
    assert.equal(await evaluate(proxy, `fetch('https://registry.npmjs.org/-/ping').then(({ status }) => status)`), 200);
    assert.equal(await evaluate(proxy, `connect('example.com:443')`), 403);
    await until(async () => (await proxy.proxyLog()).includes('example.com'));
    const lines = (await proxy.proxyLog()).split('\n').filter((line) => line.includes('通信'));
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0]!, new RegExp(`^${TIME} 通信 許可 registry\\.npmjs\\.org:443$`));
    assert.match(lines[1]!, new RegExp(`^${TIME} 通信 拒否 example\\.com:443$`));
  });

  test('許可した通信先を装って、ほかのホストには届かない', async (t) => {
    const proxy = await startProxyWithUpstream(t, {
      allowedHosts: ['registry.npmjs.org', 'api.anthropic.com'], isUpstreamPublic: true,
    });

    await t.test('TLS で接続先と同じホストを名乗れば、そのまま通す', async () => {
      assert.match(await evaluate(proxy, `getThroughTunnel('api.anthropic.com:443', 'api.anthropic.com')`), /"path":"\/inside"/);
    });

    await t.test('TLS で許可していないホストを名乗れば、切って、そのホストを拒否としてログに残す', async () => {
      assert.equal(await evaluate(proxy, `getThroughTunnel('api.anthropic.com:443', 'fronted.test')`), '');
      await until(async () => (await proxy.proxyLog()).includes('fronted.test'));
      assert.match(await proxy.proxyLog(), new RegExp(`^${TIME} 通信 拒否 fronted\\.test:443$`, 'm'));
      assert.doesNotMatch(await proxy.upstreamLog(), /fronted\.test/);
    });

    await t.test('暗号化しない要求の Host を変えても、URL のホストとして送る', async () => {
      assert.match(await evaluate(proxy, `get(3128, 'http://api.anthropic.com/plain', 'fronted.test')`), /"host":"api\.anthropic\.com"/);
    });

    await t.test('TLS を始める前に切られても、動き続ける', async () => {
      const statuses = await evaluate(proxy, `Promise.all(Array.from({ length: 30 }, () => connect('api.anthropic.com:443')))`);
      assert.deepEqual(new Set(statuses), new Set([200]));
      assert.match(await evaluate(proxy, `getThroughTunnel('api.anthropic.com:443', 'api.anthropic.com')`), /"path":"\/inside"/);
    });
  });

  test('LLM の API を中継する', async (t) => {
    const proxy = await startProxyWithUpstream(t, { allowedHosts: ['registry.npmjs.org'], llmApiKey: KEY });

    await t.test('認証のヘッダーを取り除き、API キーを付けて送る', async () => {
      const { body } = await evaluate(proxy,
        `relay('/v1/messages?beta=true', { headers: { 'x-api-key': 'dummy', authorization: 'Bearer x', host: 'evil.test' } })`);
      const { method, path, headers } = JSON.parse(body);
      assert.deepEqual([method, path], ['POST', '/v1/messages?beta=true']);
      assert.deepEqual([headers['x-api-key'], headers.host, headers.authorization], [KEY, 'api.anthropic.com', undefined]);
      assert.match(await proxy.proxyLog(), new RegExp(`^${TIME} 通信 許可 api\\.anthropic\\.com:443$`, 'm'));
    });

    await t.test('応答を、届いた分から順に返す', async () => {
      const { parts } = await evaluate(proxy, `relay('/v1/messages?stream')`);
      assert.deepEqual(parts.map(({ text }: { text: string }) => text), [1, 2, 3, 4].map((part) => `data: ${part}\n\n`));
      assert.ok(parts.at(-1).at - parts[0].at >= 1000, JSON.stringify(parts));
    });

    await t.test('429 を、そのまま返す', async () => {
      const { status, headers, body } = await evaluate(proxy, `relay('/v1/messages?429')`);
      assert.deepEqual([status, headers['retry-after'], body], [429, '7', '{"error":"rate_limit"}']);
    });

    await t.test('大きな本文が、欠けずに届く', async () => {
      const { body } = await evaluate(proxy, `relay('/v1/messages/count_tokens?large', { body: Buffer.alloc(20_000_000, 97) })`);
      assert.equal(JSON.parse(body).size, 20_000_000);
    });

    await t.test('ほかのホストの URL を送っても、LLM の API に送る', async () => {
      const response = await evaluate(proxy, `get(3129, 'http://evil.test/v1/messages')`);
      assert.match(response, /"host":"api\.anthropic\.com"/);
      assert.doesNotMatch(await proxy.upstreamLog(), /DNS \d+ evil\.test/);
    });

    for (const [target, host] of [
      ['@at-secret.test/v1', 'at-secret.test'],
      ['.dot-secret.test/v1', 'api.anthropic.com.dot-secret.test'],
      ['%2f@escaped-secret.test/v1', 'escaped-secret.test'],
    ] as const) {
      await t.test(`送り先のホストを変える ${target} を、名前を解決せずに断る`, async () => {
        assert.equal(await evaluate(proxy, `get(3129, '${target}', 'proxy').then(statusOf)`), 403);
        await until(async () => (await proxy.proxyLog()).includes(host));
        assert.match(await proxy.proxyLog(), new RegExp(`^${TIME} 通信 拒否 ${host.replaceAll('.', String.raw`\.`)}:80$`, 'm'));
        assert.doesNotMatch(await proxy.upstreamLog(), new RegExp(host));
      });
    }

    for (const path of [
      '/v1/files', '/v1/models', '/v1/messages/batches', '/v1/messages/../files', '/v1/messages/count_tokens/../../files',
      '/v1/messages%2f..%2ffiles', '/v1/messages%3f/../files',
    ]) {
      await t.test(`メッセージの送信とトークン数の計算以外の API（${path}）は、断る`, async () => {
        assert.equal(await evaluate(proxy, `get(3129, '${path}', 'proxy').then(statusOf)`), 403);
        assert.doesNotMatch(await proxy.upstreamLog(), /files|models|batches/);
      });
    }

    await t.test('Squid の管理用の URL を断る', async () => {
      assert.equal(await evaluate(proxy, `get(3129, '/squid-internal-mgr/info', 'proxy').then(statusOf)`), 403);
      await until(async () => (await proxy.proxyLog()).includes('通信 拒否 proxy:3128'));
    });

    await t.test('TRACE の応答とログに、API キーが含まれない', async () => {
      const response = await evaluate(proxy,
        String.raw`exchange(3129, 'TRACE /v1/messages HTTP/1.1\r\nHost: proxy\r\nMax-Forwards: 0\r\nConnection: close\r\n\r\n')`);
      assert.match(response, /^HTTP\/1\.1 /);
      assert.doesNotMatch(response + await proxy.proxyLog(), new RegExp(KEY));
    });
  });

  test('中継を通さない要求には、API キーを付けない', async (t) => {
    const proxy = await startProxyWithUpstream(t, {
      allowedHosts: ['registry.npmjs.org', 'api.anthropic.com'], llmApiKey: KEY, isUpstreamPublic: true,
    });
    const response = await evaluate(proxy, `get(3128, 'http://api.anthropic.com/direct')`);
    assert.match(response, /"path":"\/direct"/);
    assert.doesNotMatch(response, /x-api-key/i);
  });

  test('コンテナが何も送らなければ、プロキシからも外に送らず、ログにも書かない', async (t) => {
    const proxy = await startProxyWithUpstream(t, { allowedHosts: ['registry.npmjs.org'], llmApiKey: KEY });
    await sleep(42_000);
    assert.doesNotMatch(await proxy.proxyLog(), /通信/);
    assert.doesNotMatch(await proxy.upstreamLog(), /要求/);
  });

  test('API キーがなければ、中継しない', async (t) => {
    const proxy = await startProxyWithUpstream(t, { allowedHosts: ['registry.npmjs.org'] });
    assert.equal(await evaluate(proxy, `refusal(3129, 'proxy')`), 'ECONNREFUSED');
  });

  test('標準のネットワークのほかのコンテナからは、接続できない', async (t) => {
    const { proxyAddressOnBridge } = await startProxyWithUpstream(t, { allowedHosts: ['registry.npmjs.org'], llmApiKey: KEY });
    const script = `${helpers}\nprint(await Promise.all([3128, 3129].map((port) => refusal(port, '${proxyAddressOnBridge}'))));`;
    assert.deepEqual(JSON.parse(await runOnBridge(script)), ['ECONNREFUSED', 'ECONNREFUSED']);
  });
});
