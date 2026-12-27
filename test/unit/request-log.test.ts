import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { removeOldLogs, RequestLog, timestamp } from '../../src/daemon/request-log.ts';

const KEY = 'sk-test-0123456789';
let root: string;
let path: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'request-log-'));
  path = join(root, 'request.log');
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function* split(text: string, size: number): AsyncGenerator<Buffer> {
  const bytes = Buffer.from(text);
  for (let start = 0; start < bytes.length; start += size) yield bytes.subarray(start, start + size);
}

for (const [title, key, text, expected] of [
  ['マルチバイトの文字を壊さない', KEY, `前${KEY}後${KEY}${KEY}末尾の日本語\n`, '前***後******末尾の日本語\n'],
  ['キーの始まりに似た文字は残す', 'aab-aac', 'aaab-aaaab-aacaab-aab-aac aab-aa\n', 'aaab-aa***aab-*** aab-aa\n'],
] as const) {
  test(`区切りをまたぐ API キーを、ログでも返す末尾でも置き換え、${title}`, async () => {
    for (const size of [1, 2, 5, 17, 18, 19, 1000]) {
      const sized = join(root, `${size}.log`);
      const { tail } = await new RequestLog(sized, key).output(split(text, size));
      assert.equal(await readFile(sized, 'utf8'), expected, `${size}バイトずつ`);
      assert.equal(tail, expected, `${size}バイトずつ`);
    }
  });
}

test('次の出力を待たずに、API キーの始まりかもしれない末尾のほかは書く', async () => {
  const seen: string[] = [];
  await new RequestLog(path, KEY).output((async function* () {
    yield Buffer.from(`1行目\n${KEY.slice(0, 5)}`);
    seen.push(await readFile(path, 'utf8'));
    yield Buffer.from('終わり\n');
  })());
  assert.deepEqual(seen, ['1行目\n']);
  assert.equal(await readFile(path, 'utf8'), `1行目\n${KEY.slice(0, 5)}終わり\n`);
});

test('返す末尾は 16 KiB までにする', async () => {
  const { tail } = await new RequestLog(path, KEY).output(split(`${'x'.repeat(100_000)}end\n`, 1000));
  assert.equal(tail.length, 16 * 1024);
  assert.ok(tail.endsWith('xend\n'));
});

test('常駐プロセスの行は、日時を付けて行の頭から書く', async () => {
  const log = new RequestLog(path, KEY);
  log.line('開始');
  await log.output(split('改行のない出力', 100));
  await log.output(split('', 1));
  log.line(`値は ${KEY}`);
  const time = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`;
  assert.match(await readFile(path, 'utf8'), new RegExp(`^${time} 開始\n改行のない出力\n${time} 値は \\*\\*\\*\n$`));
});

test('書けなければ、例外にせず、最初の1回だけ標準エラーに出す', () => {
  const printed = mock.method(console, 'error', () => {});
  const log = new RequestLog(join(root, 'none', 'x.log'), KEY);
  log.line('行');
  log.line('行');
  assert.equal(printed.mock.callCount(), 1);
  assert.match(String(printed.mock.calls[0]?.arguments[0]), /^ログに書けません: ENOENT/);
  printed.mock.restore();
});

test('始めてから90日を過ぎた依頼のログだけを消し、ほかのファイルは残す', async () => {
  const now = new Date('2026-04-01T00:00:00.000Z');
  const daysAgo = (days: number) => timestamp(new Date(now.getTime() - days * 24 * 60 * 60 * 1000));
  const kept = [`PROJ-2-${daysAgo(90)}.log`, `PROJ-3-${daysAgo(0)}.log`, 'service.log', `${daysAgo(100)}.log`, `PROJ-4-${daysAgo(100)}.txt`];
  for (const name of [`PROJ-1-${daysAgo(91)}.log`, `A_B1-10-${daysAgo(400)}.log`, ...kept]) await writeFile(join(root, name), '');
  await removeOldLogs(root, now);
  assert.deepEqual((await readdir(root)).sort(), kept.sort());
});
