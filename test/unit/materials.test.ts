import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { attachmentFileName, writeMaterials } from '../../src/daemon/materials.ts';
import { AI, comment, issue, issueRequest } from '../support/fixtures.ts';

process.env.TZ = 'Asia/Tokyo';

const alice = { id: 1, name: 'alice' };
const bob = { id: 2, name: 'bob' };

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'materials-'));
});
afterEach(() => rm(directory, { recursive: true }));

test('添付ファイルの名前は、ディレクトリの外を指せない', () => {
  for (const name of ['../../etc/passwd', '..', '/etc/passwd', 'a\\..\\b', 'a\0b', '長'.repeat(300) + '.png']) {
    const fileName = attachmentFileName({ id: 7, name });
    assert.equal(basename(fileName), fileName);
    assert.ok(fileName.startsWith('7-'));
    assert.ok(Buffer.byteLength(fileName) <= 255);
  }
  assert.equal(attachmentFileName({ id: 7, name: '案内図.png' }), '7-案内図.png');
});

test('長い名前は、拡張子を残して文字の区切りで縮める', () => {
  assert.equal(attachmentFileName({ id: 7, name: '長'.repeat(300) + '.png' }), `7-${'長'.repeat(83)}.png`);
  assert.equal(attachmentFileName({ id: 7, name: '𠮷'.repeat(100) }), `7-${'𠮷'.repeat(63)}`);
});

test('拡張子だけで長すぎる名前も、255バイト以内に収める', () => {
  assert.equal(attachmentFileName({ id: 7, name: 'a.' + '長'.repeat(300) }), `7-a.${'長'.repeat(83)}`);
});

test('課題、コメント、添付ファイルを書き出す', async () => {
  await writeMaterials(directory, {
    request: issueRequest({
      issue: issue({ issueKey: 'PROJ-1', summary: '件名', description: '本文' }),
      comments: [comment({ content: '1つ目', createdUser: alice }), comment({ content: null, createdUser: bob }), comment({ content: '2つ目', createdUser: bob })],
    }),
    ai: AI,
    attachments: [{ fileName: '7-案内図.png', content: new Uint8Array([1, 2]) }],
  });
  const issueText = await readFile(join(directory, 'issue.md'), 'utf8');
  const commentsText = await readFile(join(directory, 'comments.md'), 'utf8');
  assert.match(issueText, /PROJ-1[\s\S]*件名[\s\S]*本文/);
  assert.ok(commentsText.indexOf('1つ目') < commentsText.indexOf('2つ目'));
  assert.match(commentsText, new RegExp(alice.name));
  assert.deepEqual(await readdir(join(directory, 'attachments')), ['7-案内図.png']);
  assert.deepEqual(await readFile(join(directory, 'attachments', '7-案内図.png')), Buffer.from([1, 2]));
});

test('コメントには、常駐マシンのタイムゾーンの日時と書いた人を付け、本文のないコメントは省く', async () => {
  await writeMaterials(directory, {
    request: issueRequest({
      comments: [
        comment({ content: '1つ目', created: '2026-01-01T00:00:00Z', createdUser: alice }),
        comment({ content: null, created: '2026-01-02T00:00:00Z', createdUser: bob }),
        comment({ content: '2つ目', created: '2026-01-03T00:00:00Z', createdUser: null }),
      ],
    }),
    ai: AI,
    attachments: [],
  });
  assert.equal(
    await readFile(join(directory, 'comments.md'), 'utf8'),
    '## 2026-01-01 09:00:00 GMT+09:00 alice\n\n1つ目\n\n## 2026-01-03 09:00:00 GMT+09:00 （不明）\n\n2つ目\n',
  );
  assert.deepEqual(await readdir(join(directory, 'attachments')), []);
});

for (const [textFormat, name] of [['markdown', 'Markdown'], ['backlog', 'Backlog 記法']] as const) {
  test(`依頼者、依頼された日時、自分の表示名、記法（${name}）を書き出す`, async () => {
    const request = issueRequest({ requester: alice, requestedAt: '2026-01-02T00:00:00Z', textFormat });
    await writeMaterials(directory, { request, ai: AI, attachments: [] });
    assert.equal(await readFile(join(directory, 'request.md'), 'utf8'), [
      '- alice が、2026-01-02 09:00:00 GMT+09:00 に依頼した',
      '- あなたの Backlog での表示名は AI で、この名前のコメントは、前の依頼であなたの側から送ったものである',
      `- Backlog に送る文章は、${name}で書く`,
      '',
    ].join('\n'));
  });
}
