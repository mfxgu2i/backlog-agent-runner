import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { BacklogClient, type Document } from '../../src/daemon/backlog.ts';
import type { Lookup } from '../../src/daemon/inbox.ts';
import { createLookup } from '../../src/daemon/lookup.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { comment, document, issue, requester } from '../support/fixtures.ts';

process.env.TZ = 'Asia/Tokyo';

const MORE = '20件まで表示しています。ほかにもありうるので、語を足して探し直してください。';

let root: string;
let logPath: string;
let backlog: FakeBacklog;
let lookup: Lookup;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lookup-'));
  logPath = join(root, 'request.log');
  backlog = await FakeBacklog.start();
  const client = new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY });
  lookup = createLookup({ client, projectId: 1, log: new RequestLog(logPath, 'sk-test') });
});
afterEach(async () => {
  await backlog.close();
  await rm(root, { recursive: true, force: true });
});

const search = (keyword: string) => lookup({ tool: 'search_project', arguments: { keyword } });
const read = (id: string, start = 0) => lookup({ tool: 'read_project', arguments: { id, start } });

function publish(...documents: Document[]): void {
  backlog.documents = documents;
  backlog.activeDocuments = documents.map(({ id, title }) => ({ id, name: title }));
}

async function issueExcerpt(description: string, keyword: string): Promise<string | undefined> {
  backlog.issues = [issue({ description, summary: keyword })];
  const { message } = await search(keyword);
  return message.split('\n')[3]?.trim();
}

test('見つかった課題とドキュメントを、件数と抜粋を付けて分けて返す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-2', summary: '公開する', description: '公開の\n\n手順です', status: { id: 2, name: '処理中' } })];
  publish(document({ id: 'a'.repeat(32), title: '公開の手順', plain: '確かめてから公開する' }));
  assert.deepEqual(await search('公開'), {
    accepted: true,
    message: `## 課題（1件）

- PROJ-2 公開する（処理中、2026-01-01 09:00:00 GMT+09:00 更新）
  公開の 手順です

## ドキュメント（1件）

- ${'a'.repeat(32)} 公開の手順（2026-01-01 09:00:00 GMT+09:00 更新）
  確かめてから公開する
`,
  });
});

test('見つからなければ、0件であることを返す', async () => {
  assert.deepEqual(await search('温泉'), { accepted: true, message: '## 課題（0件）\n\n## ドキュメント（0件）\n' });
});

test('ほかのプロジェクトの課題とドキュメントは探さない', async () => {
  backlog.issues = [issue({ projectId: 2, summary: '公開' })];
  publish(document({ projectId: 2, title: '公開' }));
  assert.equal((await search('公開')).message, '## 課題（0件）\n\n## ドキュメント（0件）\n');
});

test('20件に達したほうにだけ、ほかにもありうることを書く', async () => {
  backlog.issues = Array.from({ length: 21 }, () => issue({ summary: '公開' }));
  publish(...Array.from({ length: 19 }, () => document({ title: '公開' })));
  const { message } = await search('公開');
  assert.ok(message.startsWith(`## 課題（20件）\n\n${MORE}\n\n- `), message);
  assert.match(message, /## ドキュメント（19件）\n\n- /);
});

test('ゴミ箱のドキュメントは、一覧にも件数にも入れない', async () => {
  const kept = document({ title: '公開の手順' });
  const child = document({ title: '公開の確認' });
  const trashed = document({ title: '公開の古い手順' });
  backlog.documents = [trashed, kept, child];
  backlog.activeDocuments = [{ id: kept.id, children: [{ id: child.id }] }];
  backlog.trashedDocuments = [{ id: trashed.id }];
  const { message } = await search('公開');
  assert.match(message, /ドキュメント（2件）/);
  assert.ok(message.includes(kept.id) && message.includes(child.id) && !message.includes(trashed.id), message);
});

test('ドキュメントの機能を使っていないプロジェクトでも、課題を探せる', async () => {
  backlog.useDocument = false;
  backlog.issues = [issue({ summary: '公開' })];
  const { accepted, message } = await search('公開');
  assert.equal(accepted, true);
  assert.match(message, /課題（1件）[^]*ドキュメント（0件）/);
});

test('題名も本文もないドキュメントは、題名がないことを書き、抜粋を省く', async () => {
  const { title, plain, ...untitled } = document();
  publish(untitled);
  backlog.documents = [{ ...untitled }];
  const { message } = await search('undefined');
  assert.ok(message.endsWith(`## ドキュメント（1件）\n\n- ${untitled.id} （題名なし）（2026-01-01 09:00:00 GMT+09:00 更新）\n`), message);
});

test('本文のない課題が混ざっていても探せて、読める', async () => {
  backlog.issues = [
    issue({ issueKey: 'PROJ-1', summary: '公開', description: null }), issue({ issueKey: 'PROJ-2', summary: '公開' }),
  ];
  const { accepted, message } = await search('公開');
  assert.equal(accepted, true);
  assert.match(message, /課題（2件）\n\n- PROJ-1 [^\n]*\n- PROJ-2 [^\n]*\n  本文\n/);
  assert.deepEqual(await read('PROJ-1'), {
    accepted: true, message: '# PROJ-1 公開\n\n状態: 未対応\n更新: 2026-01-01 09:00:00 GMT+09:00\n',
  });
});

test('抜粋は、語の50文字前から200文字にする', async () => {
  const excerpt = await issueExcerpt(`${'前'.repeat(100)}公開${'後'.repeat(300)}`, '公開');
  assert.equal(excerpt, `${'前'.repeat(50)}公開${'後'.repeat(148)}`);
});

test('語が本文になければ、先頭の200文字を抜粋にする', async () => {
  assert.equal(await issueExcerpt('本'.repeat(300), '公開'), '本'.repeat(200));
});

test('複数の語では、OR を除いて、最も前にある語の場所を抜粋にする', async () => {
  const excerpt = await issueExcerpt(`OR${'前'.repeat(100)}手順${'間'.repeat(300)}公開`, '公開 OR 手順');
  assert.equal(excerpt?.slice(50, 52), '手順');
});

test('大文字と小文字を区別せずに、語の場所を探す', async () => {
  assert.equal((await issueExcerpt(`${'前'.repeat(100)}README`, 'readme'))?.slice(50), 'README');
});

test('記号を含む語でも、その場所を抜粋にする', async () => {
  assert.equal((await issueExcerpt(`${'前'.repeat(100)}C++ (仮)`, 'C++ (仮)'))?.slice(50), 'C++ (仮)');
});

test('抜粋の境目に絵文字があっても、文字を壊さない', async () => {
  const excerpt = await issueExcerpt(`${'🍵'.repeat(100)}公開${'🍵'.repeat(300)}`, '公開');
  assert.equal(excerpt, `${'🍵'.repeat(50)}公開${'🍵'.repeat(148)}`);
});

test('課題を読むと、状態と本文に続けて、本文のあるコメントを返す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-2', status: { id: 2, name: '処理中' } })];
  backlog.comments = [comment({ createdUser: requester }), comment({ content: null })];
  assert.deepEqual(await read('PROJ-2'), {
    accepted: true,
    message: `# PROJ-2 件名

状態: 処理中
更新: 2026-01-01 09:00:00 GMT+09:00

本文

## 2026-01-01 09:00:00 GMT+09:00 依頼者

コメント
`,
  });
});

test('ドキュメントを読むと、題名と本文を返す', async () => {
  const target = document({ title: '公開の手順' });
  publish(target);
  assert.deepEqual(await read(target.id), {
    accepted: true, message: '# 公開の手順\n\n更新: 2026-01-01 09:00:00 GMT+09:00\n\n本文\n',
  });
});

test('題名も本文もないドキュメントも読める', async () => {
  const { title, plain, ...untitled } = document();
  publish(untitled);
  assert.deepEqual(await read(untitled.id), { accepted: true, message: '# （題名なし）\n\n更新: 2026-01-01 09:00:00 GMT+09:00\n' });
});

test('長い本文は、示された start で続けて読むと、抜けも重なりもなく元に戻る', async () => {
  const body = Array.from({ length: 25_000 }, (_, index) => (index % 7 === 0 ? '🍵' : String(index % 10))).join('');
  const target = document({ plain: body });
  publish(target);
  let whole = '';
  const starts: number[] = [];
  for (let start: number | undefined = 0; start !== undefined;) {
    starts.push(start);
    const { message }: { message: string } = await read(target.id, start);
    const more = /\n\n（続きがあります。start に (\d+) を渡すと、続きを読めます）\n$/.exec(message);
    const part: string = more ? message.slice(0, more.index) : message;
    if (more) assert.equal([...part].length, 10_000);
    whole += part;
    start = more ? Number(more[1]) : undefined;
  }
  assert.deepEqual(starts, [0, 10_000, 20_000]);
  assert.equal(whole, `# 題名\n\n更新: 2026-01-01 09:00:00 GMT+09:00\n\n${body}\n`);
});

test('start が終わりを超えていたら、続きがないことを返す', async () => {
  const target = document();
  publish(target);
  assert.deepEqual(await read(target.id, 10_000), { accepted: true, message: 'これより後ろに続きはありません。' });
});

test('ほかのプロジェクトの課題とドキュメントは、内容を返さずに断る', async () => {
  const other = document({ projectId: 2, title: '秘密' });
  publish(other);
  backlog.issues = [issue({ projectId: 2, issueKey: 'OTHER-1', summary: '秘密' })];
  const refused = { accepted: false, message: 'このプロジェクトの課題やドキュメントではないので、読めません。' };
  assert.deepEqual(await read('OTHER-1'), refused);
  assert.deepEqual(await read(other.id), refused);
  assert.equal(backlog.lastQuery('/comments'), undefined);
});

test('ゴミ箱のドキュメントは、内容を返さずに断る', async () => {
  const trashed = document();
  backlog.documents = [trashed];
  backlog.trashedDocuments = [{ id: trashed.id }];
  assert.deepEqual(await read(trashed.id), {
    accepted: false, message: 'ゴミ箱にあるドキュメントなので、読めません。',
  });
});

for (const [name, run] of [['検索', () => search('公開')], ['読み取り', () => read('PROJ-1')]] as const) {
  test(`${name}に失敗したら、やり直さずに理由を返し、ログにも残す`, async () => {
    backlog.failNext(429, { errors: [{ message: 'Too many requests.' }] });
    const { accepted, message } = await run();
    assert.equal(accepted, false);
    assert.match(message, /^調べられませんでした: GET .* 429 .*Too many requests\./);
    assert.ok((await readFile(logPath, 'utf8')).includes(message));
    assert.equal(backlog.requests.length, 1);
  });
}

test('調べるのは、検索と読み取りを合わせて100回までで、超えたら Backlog を呼ばずに断る', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1' })];
  for (let number = 0; number < 50; number += 1) {
    assert.equal((await search('公開')).accepted, true);
    assert.equal((await read('PROJ-1')).accepted, true);
  }
  const requestCount = backlog.requests.length;
  assert.deepEqual(await search('公開'), {
    accepted: false, message: '調べられる回数の上限（100回）に達しました。分かったことで作業を進めてください。',
  });
  assert.equal(backlog.requests.length, requestCount);
});
