import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe } from 'node:test';
import { launchdManager } from '../../src/service/launchd.ts';
import { testServiceManager } from '../support/service-manager.ts';

describe('launchd', { skip: process.platform !== 'darwin' && 'macOS だけで動かす', timeout: 300_000 }, () => {
  let root: string;
  const name = `backlog-agent-runner-test-${randomUUID()}`;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'launchd-test-'));
    await mkdir(directory());
  });
  after(async () => {
    await manager().unregister();
    await rm(root, { recursive: true, force: true });
  });

  const directory = () => join(root, "a & b %c's");
  const manager = () => launchdManager({ name, directory: directory() });
  testServiceManager(manager, directory);
});
