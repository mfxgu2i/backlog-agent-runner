import assert from 'node:assert/strict';
import { test } from 'node:test';
import { includesSecret } from '../../src/daemon/secret.ts';

const SECRET = 'sk-test-0123456789';

async function* chunksOf(...parts: Buffer[]): AsyncGenerator<Buffer> {
  yield* parts;
}

test('出力がどこで区切れても、値を含むことが分かる', async () => {
  const bytes = Buffer.from(`\0前${SECRET}後\n`);
  for (let at = 0; at <= bytes.length; at += 1) {
    assert.equal(await includesSecret(chunksOf(bytes.subarray(0, at), bytes.subarray(at)), SECRET), true, `${at}`);
  }
  assert.equal(await includesSecret(chunksOf(...[...bytes].map((byte) => Buffer.from([byte]))), SECRET), true);
});

test('一部だけなら、含むことにしない', async () => {
  assert.equal(await includesSecret(chunksOf(Buffer.from(SECRET.slice(0, -1)), Buffer.from(SECRET.slice(1))), SECRET), false);
  assert.equal(await includesSecret(chunksOf(), SECRET), false);
});
