import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { BacklogClient } from '../../src/daemon/backlog.ts';
import { attachmentFileNames, writeMaterials } from '../../src/daemon/materials.ts';
import type { IssueRequest } from '../../src/daemon/process-issue.ts';
import { FakeBacklog } from '../support/fake-backlog.ts';
import { AI, comment, issue, issueRequest } from '../support/fixtures.ts';

process.env.TZ = 'Asia/Tokyo';

const alice = { id: 1, name: 'alice' };
const bob = { id: 2, name: 'bob' };

let directory: string;
let backlog: FakeBacklog;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'materials-'));
  backlog = await FakeBacklog.start();
});
afterEach(async () => {
  await backlog.close();
  await rm(directory, { recursive: true });
});

const write = (request: IssueRequest) => writeMaterials(directory, {
  request, ai: AI, client: new BacklogClient({ baseUrl: backlog.url, apiKey: FakeBacklog.API_KEY }),
});

const fileNames = (...names: string[]) => attachmentFileNames(names.map((name, index) => ({ id: index + 7, name })));

test('添付ファイルの名前は、重ならなければ変えない', () => {
  assert.deepEqual(fileNames('案内図.png', 'data.csv'), ['案内図.png', 'data.csv']);
});

test('同じ名前の添付ファイルには、どれにも番号を付ける', () => {
  assert.deepEqual(fileNames('a.png', 'b.png', 'a.png'), ['7-a.png', 'b.png', '9-a.png']);
});

test('番号を付けた名前が、ほかの添付ファイルの名前と重なったら、そちらにも番号を付ける', () => {
  assert.deepEqual(fileNames('a.png', 'a.png', '7-a.png'), ['7-a.png', '8-a.png', '9-7-a.png']);
  assert.deepEqual(fileNames('a', 'a', '7-a', '9-7-a'), ['7-a', '8-a', '9-7-a', '10-9-7-a']);
});

test('大文字と小文字や、濁点の表し方だけが違う名前も、同じ名前として扱う', () => {
  assert.deepEqual(fileNames('a.png', 'A.PNG'), ['7-a.png', '8-A.PNG']);
  assert.deepEqual(fileNames('straße.txt', 'STRASSE.txt'), ['7-straße.txt', '8-STRASSE.txt']);
  const [composed, decomposed] = ['ガ.png'.normalize('NFC'), 'ガ.png'.normalize('NFD')];
  assert.deepEqual(fileNames(composed, decomposed), [`7-${composed}`, `8-${decomposed}`]);
});

test('添付ファイルの名前は、ディレクトリの外を指せない', () => {
  assert.deepEqual(
    fileNames('../../etc/passwd', '..', '.', '', '/etc/hosts', 'a\\..\\b', 'a\0b'),
    ['.._.._etc_passwd', '8-..', '9-.', '10-', '_etc_hosts', 'a_.._b', 'a_b'],
  );
});

test('長い名前は、拡張子を残して文字の区切りで縮める', () => {
  assert.deepEqual(
    fileNames('長'.repeat(300) + '.png', '𠮷'.repeat(100)),
    [`${'長'.repeat(83)}.png`, '𠮷'.repeat(63)],
  );
});

test('縮めて同じになった名前にも番号を付け、255バイト以内に収める', () => {
  const names = fileNames('長'.repeat(300) + '1.png', '長'.repeat(300) + '2.png');
  assert.deepEqual(names, [`7-${'長'.repeat(83)}.png`, `8-${'長'.repeat(83)}.png`]);
  assert.ok(names.every((name) => Buffer.byteLength(name) <= 255));
});

test('拡張子だけで長すぎる名前も、255バイト以内に収める', () => {
  assert.deepEqual(fileNames('a.' + '長'.repeat(300)), [`a.${'長'.repeat(84)}`]);
});

test('拡張子が長すぎて縮めるときも、番号は残す', () => {
  const name = 'a.' + 'x'.repeat(253);
  assert.deepEqual(
    attachmentFileNames([{ id: 71, name }, { id: 72, name }]),
    [`71-a.${'x'.repeat(250)}`, `72-a.${'x'.repeat(250)}`],
  );
});

test('同じ名前の添付ファイルを、それぞれの中身で書き出す', async () => {
  backlog.attachments = new Map([[7, new Uint8Array([1])], [9, new Uint8Array([2])]]);
  await write(issueRequest({ issue: issue({ attachments: [{ id: 7, name: 'a.png' }, { id: 9, name: 'a.png' }] }) }));
  assert.deepEqual(await readFile(join(directory, 'attachments', '7-a.png')), Buffer.from([1]));
  assert.deepEqual(await readFile(join(directory, 'attachments', '9-a.png')), Buffer.from([2]));
});

test('課題、コメント、添付ファイルを書き出す', async () => {
  backlog.attachments = new Map([[7, new Uint8Array([1, 2])], [8, new Uint8Array([3])]]);
  await write(issueRequest({
    issue: issue({
      issueKey: 'PROJ-1', summary: '件名', description: '本文',
      attachments: [{ id: 7, name: '案内図.png' }, { id: 8, name: '../a.txt' }],
    }),
    comments: [comment({ content: '1つ目', createdUser: alice }), comment({ content: null, createdUser: bob }), comment({ content: '2つ目', createdUser: bob })],
  }));
  const issueText = await readFile(join(directory, 'issue.md'), 'utf8');
  const commentsText = await readFile(join(directory, 'comments.md'), 'utf8');
  assert.match(issueText, /PROJ-1[\s\S]*件名[\s\S]*本文/);
  assert.ok(commentsText.indexOf('1つ目') < commentsText.indexOf('2つ目'));
  assert.match(commentsText, new RegExp(alice.name));
  assert.deepEqual((await readdir(join(directory, 'attachments'))).sort(), ['.._a.txt', '案内図.png']);
  assert.deepEqual(await readFile(join(directory, 'attachments', '案内図.png')), Buffer.from([1, 2]));
});

test('コメントには、常駐マシンのタイムゾーンの日時と書いた人を付け、本文のないコメントは省く', async () => {
  await write(issueRequest({
    comments: [
      comment({ content: '1つ目', created: '2026-01-01T00:00:00Z', createdUser: alice }),
      comment({ content: null, created: '2026-01-02T00:00:00Z', createdUser: bob }),
      comment({ content: '2つ目', created: '2026-01-03T00:00:00Z', createdUser: null }),
    ],
  }));
  assert.equal(
    await readFile(join(directory, 'comments.md'), 'utf8'),
    '## 2026-01-01 09:00:00 GMT+09:00 alice\n\n1つ目\n\n## 2026-01-03 09:00:00 GMT+09:00 （不明）\n\n2つ目\n',
  );
  assert.deepEqual(await readdir(join(directory, 'attachments')), []);
});

for (const [textFormat, name] of [['markdown', 'Markdown'], ['backlog', 'Backlog 記法']] as const) {
  test(`依頼者、依頼された日時、自分の表示名、記法（${name}）を書き出す`, async () => {
    await write(issueRequest({ requester: alice, requestedAt: '2026-01-02T00:00:00Z', textFormat }));
    assert.equal(await readFile(join(directory, 'request.md'), 'utf8'), [
      '- alice が、2026-01-02 09:00:00 GMT+09:00 に依頼した',
      '- あなたの Backlog での表示名は AI で、この名前のコメントは、前の依頼であなたの側から送ったものである',
      `- Backlog に送る文章は、${name}で書く`,
      '',
    ].join('\n'));
  });
}

test('添付ファイルがあれば、置いた名前を request.md に並べる', async () => {
  const attachments = [{ id: 7, name: '.htaccess' }, { id: 8, name: 'a.png' }, { id: 9, name: 'a.png' }];
  backlog.attachments = new Map(attachments.map(({ id }) => [id, new Uint8Array([id])]));
  await write(issueRequest({ issue: issue({ attachments }) }));
  assert.match(await readFile(join(directory, 'request.md'), 'utf8'), new RegExp([
    '\n- 添付ファイルは、`attachments/` に次の名前で置いてある',
    '  - \\.htaccess', '  - 8-a\\.png', '  - 9-a\\.png', '$',
  ].join('\n')));
});

test('課題の本文がなければ、issue.md には件名だけを書く', async () => {
  await write(issueRequest({ issue: issue({ issueKey: 'PROJ-1', summary: '件名', description: null }) }));
  assert.equal(await readFile(join(directory, 'issue.md'), 'utf8'), '# PROJ-1 件名\n\n\n');
});
