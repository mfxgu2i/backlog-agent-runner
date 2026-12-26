import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { systemdManager } from '../../../src/service/systemd.ts';
import { testServiceManager } from '../../support/service-manager.ts';

describe('linger を有効にした systemd', () => {
  const manager = systemdManager();
  let directory: string;

  before(async () => {
    directory = join(await mkdtemp(join(tmpdir(), 'systemd-test-')), "a & b %c's");
    await mkdir(directory);
  });
  after(() => manager.unregister());

  testServiceManager(() => manager, () => directory);

  test('ログアウトについての注意は示さない', async () => {
    assert.equal(await manager.advice(), undefined);
  });
});
