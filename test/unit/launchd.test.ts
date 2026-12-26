import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { launchdManager, plistFor } from '../../src/service/launchd.ts';

test('plist に、コマンド、PATH、ログ、起動し直す指定を書く', () => {
  const plist = plistFor('name', { command: ['/a & b/node', '/c/cli.js', 'start'], path: '/x:/y', logFile: '/d/service.log' });
  assert.match(plist, /<key>Label<\/key>\s*<string>name<\/string>/);
  assert.match(plist, /<string>\/a &amp; b\/node<\/string>\s*<string>\/c\/cli\.js<\/string>\s*<string>start<\/string>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/x:\/y<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(plist, /<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/);
  assert.equal(plist.match(/<string>\/d\/service\.log<\/string>/g)?.length, 2);
});

test('画面にログインしていなくても、登録の有無を示し、登録を消せる', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'launchd-'));
  const path = process.env.PATH;
  t.after(async () => {
    process.env.PATH = path;
    await rm(root, { recursive: true });
  });
  await writeFile(join(root, 'launchctl'), '#!/bin/sh\necho "Could not find domain for" >&2\nexit 112\n');
  await chmod(join(root, 'launchctl'), 0o755);
  await writeFile(join(root, 'name.plist'), 'plist');
  process.env.PATH = `${root}:${path}`;

  const manager = launchdManager({ name: 'name', directory: root });
  await assert.rejects(manager.assertAvailable(), /画面からログイン/);
  assert.equal(await manager.isRegistered(), true);
  assert.equal(await manager.runningPid(), undefined);
  await manager.unregister();
  assert.equal(await manager.isRegistered(), false);
  assert.deepEqual(await readdir(root), ['launchctl']);
});
