import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { formatEnv, shellQuote } from '../../src/init/env-file.ts';

test('空白や記号のある値も、parseEnv で同じ値に戻る', () => {
  const values = {
    A: 'sk-a#b=c', B: `ssh -F /dev/null -i ${shellQuote("/a b/it's #1 & 50%")} -o IdentitiesOnly=yes`, C: 'a\\nb',
  };
  assert.deepEqual({ ...parseEnv(formatEnv(values)) }, values);
});

test('.env に書けない値なら、名前だけを示して失敗する', () => {
  assert.throws(() => formatEnv({ KEY: 'a\'b`c"d' }), (error: Error) =>
    error.message.includes('KEY') && !error.message.includes('b`c'));
});

test('shellQuote で囲んだ文字列は、シェルで1つの引数として元に戻る', () => {
  const path = "/a b/it's #1 & 50% $HOME";
  assert.equal(execFileSync('sh', ['-c', `printf %s ${shellQuote(path)}`], { encoding: 'utf8' }), path);
});
