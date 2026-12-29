import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestLog } from '../../src/daemon/request-log.ts';
import { verify } from '../../src/daemon/verify.ts';

test('none ならコンテナを動かさない', async () => {
  assert.deepEqual(await verify({
    command: 'none', image: 'no-such-image:latest', bareDirectory: '/nonexistent', commit: '0'.repeat(40),
    name: 'verify-unit-test', label: 'verify-unit-test', memoryGb: 1, timeoutMs: 1000,
    log: new RequestLog('/nonexistent/log', 'sk-test'), proxy: { image: 'no-such-image:latest', allowedHosts: [] },
  }), { kind: 'skipped' });
});
