import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { RequestInbox } from '../../src/daemon/inbox.ts';
import type { LookupRequest } from '../../src/shared/exchange.ts';

const server = fileURLToPath(new URL('../../src/container/mcp-server.ts', import.meta.url));

let root: string;
let requests: string;
let responses: string;
let inbox: RequestInbox;
let started: number;
let client: Client;
let scanning: AbortController;
let scans: Promise<void>;

let lookups: LookupRequest[];

async function connect(env: Record<string, string>): Promise<Client> {
  const connected = new Client({ name: 'test', version: '0.0.0' });
  await connected.connect(
    new StdioClientTransport({ command: process.execPath, args: [server, requests, responses], env }),
  );
  return connected;
}

async function scanRepeatedly(signal: AbortSignal) {
  while (!signal.aborted) {
    await inbox.handleNext();
    await sleep(50);
  }
}

async function stopScanning() {
  scanning.abort();
  await scans;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-server-'));
  requests = join(root, 'requests');
  responses = join(root, 'responses');
  await Promise.all([requests, responses].map((directory) => mkdir(directory)));
  started = 0;
  lookups = [];
  inbox = new RequestInbox({ requests, responses }, {
    async start() {
      started += 1;
      return undefined;
    },
    findProblem: async () => undefined,
    async lookup(request) {
      lookups.push(request);
      return { accepted: true, message: '見つかりました' };
    },
  });
  client = await connect({ PROJECT_SEARCH: 'true' });
  scanning = new AbortController();
  scans = scanRepeatedly(scanning.signal);
});

afterEach(async () => {
  await client.close();
  await stopScanning();
  await rm(root, { recursive: true, force: true });
});

test('調べられるプロジェクトでは、5つのツールを見せる', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['ask', 'read_project', 'search_project', 'start', 'submit']);
});

for (const [name, env] of [['false', { PROJECT_SEARCH: 'false' }], ['未設定', {}]] as const) {
  test(`PROJECT_SEARCH が${name}なら、start、submit、ask だけを見せる`, async (t) => {
    const restricted = await connect(env);
    t.after(() => restricted.close());
    const { tools } = await restricted.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['ask', 'start', 'submit']);
  });
}

test('調べるツールは、結果をツールの結果として返し、作業を終わらせない', async () => {
  const result = await client.callTool({ name: 'read_project', arguments: { id: 'PROJ-1' } });
  assert.deepEqual(lookups, [{ tool: 'read_project', arguments: { id: 'PROJ-1', start: 0 } }]);
  assert.deepEqual(result.content, [{ type: 'text', text: '見つかりました' }]);
  assert.notEqual(result.isError, true);
  assert.equal(inbox.accepted, undefined);
});

test('要求を渡し、応答をツールの結果として返す', async () => {
  const result = await client.callTool({ name: 'ask', arguments: { question: '祝日も対象ですか。' } });
  assert.deepEqual(inbox.accepted, { tool: 'ask', arguments: { question: '祝日も対象ですか。' } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: '受け付けました。作業を終えてください。' }]);
});

for (const [name, call] of [
  ['引数を付けずに', { name: 'start' }], ['空の引数で', { name: 'start', arguments: {} }],
] as const) {
  test(`${name}着手を伝えられる`, async () => {
    const result = await client.callTool(call);
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    assert.equal(started, 1);
    assert.equal(inbox.accepted, undefined);
  });
}

test('submit の引数をそのまま渡す', async () => {
  await client.callTool({ name: 'start' });
  const request = { title: '件名', description: '説明', report: '報告', openItems: ['確認'] };
  await client.callTool({ name: 'submit', arguments: request });
  assert.deepEqual(inbox.accepted, { tool: 'submit', arguments: request });
});

test('断られたら、理由を付けてエラーとして返す', async () => {
  await client.callTool({ name: 'ask', arguments: { question: '1つ目' } });
  const result = await client.callTool({ name: 'ask', arguments: { question: '2つ目' } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [
    { type: 'text', text: 'すでに別の要求を受け付けています。作業を終えてください。' },
  ]);
});

test('引数が足りなければ、項目の名前を付けてエラーとして返す', async () => {
  const result = await client.callTool({ name: 'submit', arguments: { description: '説明', report: '報告', openItems: [] } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /title/);
});

test('応答が置かれるまで待ち、要求は書き終えた形だけを残す', async () => {
  await stopScanning();
  let settled = false;
  const call = client.callTool({ name: 'ask', arguments: { question: '質問' } }).finally(() => {
    settled = true;
  });
  await sleep(500);
  assert.equal(settled, false);
  const names = await readdir(requests);
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^[0-9a-f-]{36}\.json$/);
  assert.deepEqual(await readdir(responses), []);
  await inbox.handleNext();
  assert.notEqual((await call).isError, true);
});

test('応答を読めないときは、待ち続けずにエラーを返す', async () => {
  await stopScanning();
  await rm(responses, { recursive: true });
  await writeFile(responses, '');
  const result = await client.callTool({ name: 'ask', arguments: { question: '質問' } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /ENOTDIR/);
});
