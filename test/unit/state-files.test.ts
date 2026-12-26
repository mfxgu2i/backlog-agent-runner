import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import {
  clearCurrentIssue, clearReady, currentIssueFile, readCurrentIssue, readReady, writeCurrentIssue, writeReady,
} from '../../src/daemon/state-files.ts';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'state-files-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

test('待ち始めたことを、自分のプロセス番号とアカウントの名前で残し、消せる', async () => {
  assert.equal(await readReady(directory), undefined);
  await writeReady(directory, 'AI');
  assert.deepEqual(await readReady(directory), { pid: process.pid, account: 'AI' });
  assert.deepEqual(await readdir(directory), ['ready.json']);
  await clearReady(directory);
  assert.equal(await readReady(directory), undefined);
  await clearReady(directory);
});

test('作業中の課題のキーを残し、消せる', async () => {
  assert.equal(await readCurrentIssue(directory), undefined);
  await writeCurrentIssue(directory, 'PROJ-1');
  await writeCurrentIssue(directory, 'PROJ-2');
  assert.equal(await readCurrentIssue(directory), 'PROJ-2');
  assert.deepEqual(await readdir(directory), ['current-issue']);
  assert.equal(currentIssueFile(directory), join(directory, 'current-issue'));
  await clearCurrentIssue(directory);
  assert.equal(await readCurrentIssue(directory), undefined);
  await clearCurrentIssue(directory);
});

test('データのディレクトリがまだなくても、ないものとして扱う', async () => {
  const none = join(directory, 'none');
  await clearReady(none);
  assert.equal(await readReady(none), undefined);
  assert.equal(await readCurrentIssue(none), undefined);
});
