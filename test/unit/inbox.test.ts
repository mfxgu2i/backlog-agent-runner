import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { RequestInbox } from '../../src/daemon/inbox.ts';

const submit = { tool: 'submit', arguments: { title: '件名', description: '説明', report: '報告' } };
const A = '11111111-1111-4111-8111-111111111111.json';
const B = '22222222-2222-4222-8222-222222222222.json';

let root: string;
let requests: string;
let responses: string;
let outside: string;
let inbox: RequestInbox;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inbox-'));
  requests = join(root, 'requests');
  responses = join(root, 'responses');
  outside = join(root, 'outside');
  await Promise.all([requests, responses, outside].map((directory) => mkdir(directory)));
  inbox = new RequestInbox({ requests, responses }, async () => undefined);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const put = (name: string, body: string) => writeFile(join(requests, name), body);
const reply = async (name: string) => JSON.parse(await readFile(join(responses, name), 'utf8'));

test('正しい要求を受け付けて応答する', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.scan();
  assert.deepEqual(inbox.accepted, submit);
  assert.equal((await reply(A)).accepted, true);
  assert.deepEqual(await readdir(responses), [A]);
});

test('項目が足りなければ理由を返し、出し直しを受け付ける', async () => {
  await put(A, JSON.stringify({ tool: 'submit', arguments: { description: '説明', report: '報告' } }));
  await inbox.scan();
  assert.equal(inbox.accepted, undefined);
  assert.match((await reply(A)).message, /title/);
  await put(B, JSON.stringify(submit));
  await inbox.scan();
  assert.deepEqual(inbox.accepted, submit);
});

test('空白だけの文字列は、項目の名前と理由を返して断る', async () => {
  await put(A, JSON.stringify({ tool: 'ask', arguments: { question: ' \n　' } }));
  await inbox.scan();
  assert.equal(inbox.accepted, undefined);
  const { message } = await reply(A);
  assert.match(message, /arguments\.question/);
  assert.match(message, /空白以外の文字/);
});

test('形の正しい要求でも、問題があれば理由を返して断り、出し直しを受け付ける', async () => {
  const problems = ['コミットしていない変更があります。', undefined];
  const checked: unknown[] = [];
  inbox = new RequestInbox({ requests, responses }, async (request) => {
    checked.push(request);
    return problems.shift();
  });
  await put(A, JSON.stringify(submit));
  await inbox.scan();
  assert.equal(inbox.accepted, undefined);
  assert.deepEqual(await reply(A), { accepted: false, message: 'コミットしていない変更があります。' });
  await put(B, JSON.stringify(submit));
  await inbox.scan();
  assert.deepEqual(inbox.accepted, submit);
  assert.deepEqual(checked, [submit, submit]);
});

test('2つ目の要求は断り、1つ目を結果として残す', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.scan();
  await put(B, JSON.stringify({ tool: 'ask', arguments: { question: '質問' } }));
  await inbox.scan();
  assert.deepEqual(inbox.accepted, submit);
  assert.equal((await reply(B)).accepted, false);
});

test('同じファイルを2回は処理しない', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.scan();
  await inbox.scan();
  assert.equal((await reply(A)).accepted, true);
});

test('シンボリックリンクの中身を読まずに断る', async () => {
  await writeFile(join(outside, 'secret.json'), JSON.stringify(submit));
  await symlink(join(outside, 'secret.json'), join(requests, A));
  await inbox.scan();
  assert.equal(inbox.accepted, undefined);
  assert.equal((await reply(A)).accepted, false);
});

test('名前付きパイプがあっても止まらずに断る', { timeout: 5000 }, async () => {
  execFileSync('mkfifo', [join(requests, A)]);
  await inbox.scan();
  assert.equal((await reply(A)).accepted, false);
});

test('ソケット、ディレクトリ、読めないファイルがあっても止まらずに断る', async () => {
  const C = '33333333-3333-4333-8333-333333333333.json';
  const server = createServer().listen(join(root, 's'));
  await once(server, 'listening');
  execFileSync('mv', [join(root, 's'), join(requests, A)]);
  await mkdir(join(requests, B));
  await put(C, JSON.stringify(submit));
  await chmod(join(requests, C), 0o000);
  try {
    await inbox.scan();
  } finally {
    server.close();
  }
  assert.equal(inbox.accepted, undefined);
  for (const name of [A, B, C]) assert.equal((await reply(name)).accepted, false);
});

test('256 KiB を超える要求と、JSON でない要求を断る', async () => {
  await put(A, 'x'.repeat(256 * 1024 + 1));
  await put(B, '{');
  await inbox.scan();
  assert.equal((await reply(A)).accepted, false);
  assert.equal((await reply(B)).accepted, false);
});

test('ちょうど 256 KiB の要求は受け付ける', async () => {
  const body = JSON.stringify(submit);
  await put(A, body + ' '.repeat(256 * 1024 - Buffer.byteLength(body)));
  await inbox.scan();
  assert.deepEqual(inbox.accepted, submit);
});

test('名前が UUID でないファイルには応答しない', async () => {
  await put('result.json', JSON.stringify(submit));
  await put(`${A}.tmp`, JSON.stringify(submit));
  await inbox.scan();
  assert.equal(inbox.accepted, undefined);
  assert.deepEqual(await readdir(responses), []);
});

test('応答を書けなければ例外を投げる', async () => {
  await rm(responses, { recursive: true });
  await put(A, JSON.stringify(submit));
  await assert.rejects(inbox.scan(), { code: 'ENOENT' });
});

for (const [tool, field, limit] of [
  ['submit', 'title', 200], ['submit', 'description', 10_000], ['submit', 'report', 10_000], ['ask', 'question', 10_000],
] as const) {
  test(`${field} が${limit}文字を超える要求は、理由を返して断る`, async () => {
    const request = (length: number) => JSON.stringify({
      tool,
      arguments: { ...(tool === 'submit' ? submit.arguments : {}), [field]: 'あ'.repeat(length) },
    });
    await put(A, request(limit + 1));
    await inbox.scan();
    assert.equal(inbox.accepted, undefined);
    assert.match((await reply(A)).message, new RegExp(`arguments\\.${field}`));
    await put(B, request(limit));
    await inbox.scan();
    assert.equal((await reply(B)).accepted, true);
  });
}

const numbered = (number: number) => `${String(number).padStart(8, '0')}-1111-4111-8111-111111111111.json`;

test('1件の依頼で処理する要求は100件までで、超えたら例外を投げる', async () => {
  for (let number = 0; number < 100; number += 1) await put(numbered(number), '{');
  await inbox.scan();
  await inbox.scan();
  assert.equal((await readdir(responses)).length, 100);
  await put(numbered(100), JSON.stringify(submit));
  await assert.rejects(inbox.scan(), /要求が100件を超えました/);
  await assert.rejects(inbox.scan(), /要求が100件を超えました/);
  assert.equal((await readdir(responses)).length, 100);
  assert.equal(inbox.accepted, undefined);
});
