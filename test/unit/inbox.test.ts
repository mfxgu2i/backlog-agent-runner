import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RequestInbox, type Lookup } from '../../src/daemon/inbox.ts';
import type { AgentResponse, LookupRequest, ResultRequest } from '../../src/shared/exchange.ts';

const submit = { tool: 'submit', arguments: { title: '件名', description: '説明', report: '報告', openItems: ['確認'] } };
const start = { tool: 'start', arguments: {} };
const A = '11111111-1111-4111-8111-111111111111.json';
const B = '22222222-2222-4222-8222-222222222222.json';

const START = '00000000-0000-4000-8000-000000000000.json';

let root: string;
let requests: string;
let responses: string;
let outside: string;
let inbox: RequestInbox;
let startResults: (string | undefined)[];
let findProblem: (request: ResultRequest) => Promise<string | undefined>;
let lookups: LookupRequest[];
let lookup: Lookup;
const found: AgentResponse = { accepted: true, message: '見つかりました' };

async function handleAll() {
  let handled = true;
  while (handled) handled = await inbox.handleNext();
}

beforeEach(async () => {
  startResults = [];
  findProblem = async () => undefined;
  lookups = [];
  lookup = async (request) => {
    lookups.push(request);
    return found;
  };
  root = await mkdtemp(join(tmpdir(), 'inbox-'));
  requests = join(root, 'requests');
  responses = join(root, 'responses');
  outside = join(root, 'outside');
  await Promise.all([requests, responses, outside].map((directory) => mkdir(directory)));
  inbox = new RequestInbox({ requests, responses }, {
    start: async () => startResults.shift(),
    findProblem: (request) => findProblem(request),
    lookup: (request) => lookup(request),
  });
  await put(START, JSON.stringify(start));
  await inbox.handleNext();
  await Promise.all([requests, responses].map((directory) => rm(join(directory, START))));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const put = (name: string, body: string) => writeFile(join(requests, name), body);
const reply = async (name: string) => JSON.parse(await readFile(join(responses, name), 'utf8'));

test('正しい要求を受け付けて応答する', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
  assert.equal((await reply(A)).accepted, true);
  assert.deepEqual(await readdir(responses), [A]);
});

test('項目が足りなければ理由を返し、出し直しを受け付ける', async () => {
  await put(A, JSON.stringify({ tool: 'submit', arguments: { description: '説明', report: '報告', openItems: [] } }));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  assert.match((await reply(A)).message, /title/);
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
});

test('空白だけの文字列は、項目の名前と理由を返して断る', async () => {
  await put(A, JSON.stringify({ tool: 'ask', arguments: { question: ' \n　' } }));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  const { message } = await reply(A);
  assert.match(message, /arguments\.question/);
  assert.match(message, /空白以外の文字/);
});

test('形の正しい要求でも、問題があれば理由を返して断り、出し直しを受け付ける', async () => {
  const problems = ['コミットしていない変更があります。', undefined];
  const checked: unknown[] = [];
  findProblem = async (request) => {
    checked.push(request);
    return problems.shift();
  };
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  assert.deepEqual(await reply(A), { accepted: false, message: 'コミットしていない変更があります。' });
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
  assert.deepEqual(checked, [submit, submit]);
});

function newInbox(start: () => Promise<string | undefined>): RequestInbox {
  return new RequestInbox({ requests, responses }, { start, findProblem: async () => undefined, lookup: undefined });
}

test('着手を受け付けても結果とはみなさず、作業を続けるよう応答する', async () => {
  let started = 0;
  inbox = newInbox(async () => {
    started += 1;
    return undefined;
  });
  await put(A, JSON.stringify(start));
  await inbox.handleNext();
  assert.equal(started, 1);
  assert.equal(inbox.accepted, undefined);
  assert.deepEqual(await reply(A), { accepted: true, message: '着手を課題に知らせました。作業を進めてください。' });

  await put(B, JSON.stringify(start));
  await inbox.handleNext();
  assert.equal(started, 1);
  assert.equal((await reply(B)).accepted, true);
});

test('着手を断る理由があれば返し、着手したとはみなさない', async () => {
  inbox = newInbox(async () => '取り消されました。');
  await put(A, JSON.stringify(start));
  await inbox.handleNext();
  assert.deepEqual(await reply(A), { accepted: false, message: '取り消されました。' });
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
});

test('着手を伝えていない submit は断り、着手を伝えたあとの submit を受け付ける', async () => {
  inbox = newInbox(async () => undefined);
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  const { accepted, message } = await reply(A);
  assert.equal(accepted, false);
  assert.match(message, /start/);
  await put(START, JSON.stringify(start));
  await inbox.handleNext();
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
});

test('着手を伝えていなくても、質問は受け付ける', async () => {
  inbox = newInbox(async () => undefined);
  const ask = { tool: 'ask', arguments: { question: '質問' } };
  await put(A, JSON.stringify(ask));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, ask);
});

test('着手を課題に知らせられなければ例外を投げる', async () => {
  inbox = newInbox(async () => { throw new Error('PATCH が 500 を返しました'); });
  await put(A, JSON.stringify(start));
  await assert.rejects(inbox.handleNext(), /500/);
});

test('2つ目の要求は断り、1つ目を結果として残す', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  await put(B, JSON.stringify({ tool: 'ask', arguments: { question: '質問' } }));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
  assert.equal((await reply(B)).accepted, false);
});

test('同じファイルを2回は処理しない', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  await inbox.handleNext();
  assert.equal((await reply(A)).accepted, true);
});

test('シンボリックリンクの中身を読まずに断る', async () => {
  await writeFile(join(outside, 'secret.json'), JSON.stringify(submit));
  await symlink(join(outside, 'secret.json'), join(requests, A));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  assert.equal((await reply(A)).accepted, false);
});

test('名前付きパイプがあっても止まらずに断る', { timeout: 5000 }, async () => {
  execFileSync('mkfifo', [join(requests, A)]);
  await inbox.handleNext();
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
    await handleAll();
  } finally {
    server.close();
  }
  assert.equal(inbox.accepted, undefined);
  for (const name of [A, B, C]) assert.equal((await reply(name)).accepted, false);
});

test('256 KiB を超える要求と、JSON でない要求を断る', async () => {
  await put(A, 'x'.repeat(256 * 1024 + 1));
  await put(B, '{');
  await handleAll();
  assert.equal((await reply(A)).accepted, false);
  assert.equal((await reply(B)).accepted, false);
});

test('ちょうど 256 KiB の要求は受け付ける', async () => {
  const body = JSON.stringify(submit);
  await put(A, body + ' '.repeat(256 * 1024 - Buffer.byteLength(body)));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
});

test('名前が UUID でないファイルには応答しない', async () => {
  await put('result.json', JSON.stringify(submit));
  await put(`${A}.tmp`, JSON.stringify(submit));
  await inbox.handleNext();
  assert.equal(inbox.accepted, undefined);
  assert.deepEqual(await readdir(responses), []);
});

test('応答を書けなければ例外を投げる', async () => {
  await rm(responses, { recursive: true });
  await put(A, JSON.stringify(submit));
  await assert.rejects(inbox.handleNext(), { code: 'ENOENT' });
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
    await inbox.handleNext();
    assert.equal(inbox.accepted, undefined);
    assert.match((await reply(A)).message, new RegExp(`arguments\\.${field}`));
    await put(B, request(limit));
    await inbox.handleNext();
    assert.equal((await reply(B)).accepted, true);
  });
}

for (const [name, openItems, field] of [
  ['1000文字を超える項目', ['あ'.repeat(1001)], 'openItems\\[0\\]'], ['空白だけの項目', [' '], 'openItems\\[0\\]'],
  ['21件の項目', Array(21).fill('確認'), 'openItems'],
] as const) {
  test(`確認してほしいことに${name}がある要求は、理由を返して断る`, async () => {
    await put(A, JSON.stringify({ tool: 'submit', arguments: { ...submit.arguments, openItems } }));
    await inbox.handleNext();
    assert.equal(inbox.accepted, undefined);
    assert.match((await reply(A)).message, new RegExp(`arguments\\.${field}`));
  });
}

const numbered = (number: number) => `${String(number).padStart(8, '0')}-1111-4111-8111-111111111111.json`;

test('1件の依頼で処理する要求は200件までで、超えたら例外を投げる', async () => {
  inbox = newInbox(async () => undefined);
  for (let number = 0; number < 200; number += 1) await put(numbered(number), '{');
  await handleAll();
  assert.equal((await readdir(responses)).length, 200);
  await put(numbered(200), JSON.stringify(submit));
  await assert.rejects(inbox.handleNext(), /要求が200件を超えました/);
  await assert.rejects(inbox.handleNext(), /要求が200件を超えました/);
  assert.equal((await readdir(responses)).length, 200);
  assert.equal(inbox.accepted, undefined);
});

test('1回に1件だけ処理し、処理するものがなければ false を返す', async () => {
  for (const name of [A, B]) await put(name, '{');
  assert.equal(await inbox.handleNext(), true);
  assert.deepEqual(await readdir(responses), [A]);
  assert.equal(await inbox.handleNext(), true);
  assert.deepEqual((await readdir(responses)).sort(), [A, B]);
  assert.equal(await inbox.handleNext(), false);
});

const search = { tool: 'search_project', arguments: { keyword: '公開の手順' } };

test('調べる要求には結果を応答として返し、作業を続けさせる', async () => {
  await put(A, JSON.stringify(search));
  await inbox.handleNext();
  assert.deepEqual(lookups, [search]);
  assert.deepEqual(await reply(A), found);
  assert.equal(inbox.accepted, undefined);
});

for (const id of ['PROJ-12', 'PROJ_2-1', '01a2b3c4d5e6f708192a3b4c5d6e7f80']) {
  test(`${id} を読む要求で start を省くと、0として扱う`, async () => {
    await put(A, JSON.stringify({ tool: 'read_project', arguments: { id } }));
    await inbox.handleNext();
    assert.deepEqual(lookups, [{ tool: 'read_project', arguments: { id, start: 0 } }]);
  });
}

for (const [field, tool, args] of [
  ['keyword', 'search_project', { keyword: 'あ'.repeat(201) }],
  ['keyword', 'search_project', { keyword: ' ' }],
  ['id', 'read_project', { id: '../users/myself' }],
  ['id', 'read_project', { id: 'PROJ-1/comments' }],
  ['start', 'read_project', { id: 'PROJ-1', start: -1 }],
  ['start', 'read_project', { id: 'PROJ-1', start: 0.5 }],
] as const) {
  test(`${field} の形が違う要求（${JSON.stringify(args).slice(0, 50)}）は、調べずに理由を返す`, async () => {
    await put(A, JSON.stringify({ tool, arguments: args }));
    await inbox.handleNext();
    assert.deepEqual(lookups, []);
    const { accepted, message } = await reply(A);
    assert.equal(accepted, false);
    assert.match(message, new RegExp(`arguments\\.${field}`));
  });
}

test('着手を伝えていなくても、調べる要求は処理する', async () => {
  inbox = new RequestInbox({ requests, responses }, {
    start: async () => undefined, findProblem: async () => undefined, lookup: (request) => lookup(request),
  });
  await put(A, JSON.stringify(search));
  await inbox.handleNext();
  assert.deepEqual(await reply(A), found);
});

test('200文字の keyword は受け付ける', async () => {
  await put(A, JSON.stringify({ tool: 'search_project', arguments: { keyword: 'あ'.repeat(200) } }));
  await inbox.handleNext();
  assert.equal(lookups.length, 1);
});

test('調べる要求が断られても、submit は受け付ける', async () => {
  const refused: AgentResponse = { accepted: false, message: '調べられませんでした' };
  lookup = async () => refused;
  await put(A, JSON.stringify(search));
  await inbox.handleNext();
  assert.deepEqual(await reply(A), refused);
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
});

test('submit を受け付けたあとは、調べる要求も断る', async () => {
  await put(A, JSON.stringify(submit));
  await inbox.handleNext();
  await put(B, JSON.stringify(search));
  await inbox.handleNext();
  assert.deepEqual(lookups, []);
  assert.equal((await reply(B)).accepted, false);
});

test('調べられないプロジェクトでは、調べる要求を断り、submit は受け付ける', async () => {
  inbox = newInbox(async () => undefined);
  await put(A, JSON.stringify(search));
  await inbox.handleNext();
  assert.deepEqual(await reply(A), {
    accepted: false, message: 'このプロジェクトでは、課題とドキュメントを調べられません。',
  });
  await put(START, JSON.stringify(start));
  await inbox.handleNext();
  await put(B, JSON.stringify(submit));
  await inbox.handleNext();
  assert.deepEqual(inbox.accepted, submit);
});

test('調べる要求は、同時に始めず1件ずつ処理する', async () => {
  let running = 0;
  let most = 0;
  lookup = async () => {
    running += 1;
    most = Math.max(most, running);
    await sleep(20);
    running -= 1;
    return found;
  };
  await put(A, JSON.stringify(search));
  await put(B, JSON.stringify(search));
  await handleAll();
  assert.equal(most, 1);
  assert.equal((await readdir(responses)).length, 2);
});
