import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { tailOf, verify } from '../../src/daemon/verify.ts';

test('none ならコンテナを動かさない', async () => {
  assert.deepEqual(await verify({
    command: 'none', image: 'no-such-image:latest', bareDirectory: '/nonexistent', commit: '0'.repeat(40),
    name: 'verify-unit-test', label: 'verify-unit-test', timeoutMs: 1000, log: new RequestLog('/nonexistent/log', 'sk-test'),
  }), { kind: 'skipped' });
});

test('出力の末尾は、色の指定を除いて40行と3000文字までにする', () => {
  const output = Array.from({ length: 100 }, (_, index) => `\u001b[31m行${index}\u001b[0m`).join('\n');
  assert.equal(tailOf(output).split('\n').length, 40);
  assert.match(tailOf(output), /^行60\n/);
  assert.equal(tailOf(`${'x'.repeat(5000)}end`), `${'x'.repeat(2997)}end`);
});

test('出力の末尾からは制御文字を除き、末尾の空白や改行は数えない', () => {
  assert.equal(tailOf('a\tb\r\nc\u0007\u0000\n'), 'a\tb\nc');
  assert.equal(tailOf(`原因${'\n'.repeat(3000)}\u001b[0m\n`), '原因');
});
