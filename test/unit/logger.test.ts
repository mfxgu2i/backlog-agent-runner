import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { createLogger, logger } from '../../src/logger.ts';
import { packageVersion } from '../../src/package-root.ts';

const { isTTY } = process.stderr;
const { FORCE_COLOR, NO_COLOR } = process.env;
let lines: string[];

beforeEach(() => {
  delete process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  lines = [];
  mock.method(console, 'error', (line: string) => lines.push(line));
});

afterEach(() => {
  mock.restoreAll();
  process.stderr.isTTY = isTTY;
  for (const [name, value] of Object.entries({ FORCE_COLOR, NO_COLOR })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function writeAll(): void {
  logger.info('work', 'はじめ');
  logger.success('ready', '待ちます');
  logger.warn('poll', '注意');
  logger.error('error', '失敗');
}

test('端末では、時分秒と、記号とラベルに色を付けて出す', () => {
  process.stderr.isTTY = true;
  writeAll();
  assert.deepEqual(lines.map((line) => stripVTControlCharacters(line).replace(/^\d\d:\d\d:\d\d /, '')),
    ['$ work はじめ', '+ ready 待ちます', '⚠ poll 注意', '- error 失敗']);
  assert.deepEqual(lines.map((line) => /\x1b\[(3\dm).*\x1b\[\1/.exec(line)?.[1]), ['36m', '32m', '33m', '31m']);
});

test('端末でなければ、色を付けず、日付のある時刻で出す', () => {
  process.stderr.isTTY = false;
  writeAll();
  assert.deepEqual(lines.map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, '')),
    ['$ work はじめ', '+ ready 待ちます', '⚠ poll 注意', '- error 失敗']);
});

test('名前と版は、端末では枠で囲み、ほかでは1行にする', () => {
  process.stderr.isTTY = true;
  logger.banner('起動しています');
  const banner = lines.splice(0).join('\n');
  const [top, name, caption, bottom] = stripVTControlCharacters(banner).trim().split('\n').map((line) => line.trim());
  assert.equal(top, `╭${'─'.repeat(38)}╮`);
  assert.equal(name, `│  BACKLOG-AGENT-RUNNER v${packageVersion}│`);
  assert.equal(caption, '│  起動しています│');
  assert.equal(bottom, `╰${'─'.repeat(38)}╯`);
  assert.equal(banner.split('\x1b[42G').length, 3);
  process.stderr.isTTY = false;
  logger.banner('起動しています');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!, /[╭│╰]|\x1b/);
  for (const shown of [stripVTControlCharacters(banner), lines[0]!]) {
    assert.match(shown, new RegExp(`BACKLOG-AGENT-RUNNER v${packageVersion}[\\s\\S]*起動しています`));
  }
});

test('stdout を選ぶと、同じ形で標準出力に出す', () => {
  const printed: string[] = [];
  mock.method(console, 'log', (line: string) => printed.push(line));
  createLogger('stdout').success('service', '動いています');
  assert.match(printed.join('\n'), /\+.* service.* 動いています$/);
  assert.deepEqual(lines, []);
});
