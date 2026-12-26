import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { removeTree } from '../../src/daemon/remove-tree.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'remove-tree-'));
});
afterEach(() => {
  execFileSync('chmod', ['-R', 'u+rwx', root]);
  execFileSync('rm', ['-rf', root]);
});

test('権限を落としたディレクトリが中にあっても消す', async () => {
  const target = join(root, 'target');
  await mkdir(join(target, 'a', 'b'), { recursive: true });
  await writeFile(join(target, 'a', 'b', 'file'), 'x', { mode: 0o000 });
  await chmod(join(target, 'a', 'b'), 0o000);
  await chmod(join(target, 'a'), 0o500);
  await chmod(target, 0o000);
  await removeTree(target);
  assert.deepEqual(await readdir(root), []);
});

const makeDeep = `
  const fs = require('node:fs');
  for (let depth = 0; depth < 50; depth += 1) {
    fs.mkdirSync('d'.repeat(100));
    process.chdir('d'.repeat(100));
  }
  fs.writeFileSync('file', 'x');
  fs.mkdirSync('locked');
  fs.chmodSync('locked', 0o000);
`;

test('パスの長さの上限を超える深さがあっても消す', async () => {
  const target = join(root, 'target');
  await mkdir(target);
  execFileSync(process.execPath, ['-e', makeDeep], { cwd: target });
  await removeTree(target);
  assert.deepEqual(await readdir(root), []);
});

test('シンボリックリンクはたどらず、リンクの先の権限と中身を変えない', async () => {
  const outside = join(root, 'outside');
  const target = join(root, 'target');
  await mkdir(outside);
  await writeFile(join(outside, 'file'), 'x');
  await chmod(outside, 0o500);
  await mkdir(target);
  await symlink(outside, join(target, 'link'));
  await symlink(outside, join(root, 'top'));
  try {
    await removeTree(target);
    await removeTree(join(root, 'top'));
    assert.deepEqual(await readdir(root), ['outside']);
    assert.equal((await lstat(outside)).mode & 0o777, 0o500);
    assert.deepEqual(await readdir(outside), ['file']);
  } finally {
    await chmod(outside, 0o700);
  }
});

test('ないものを渡されても失敗しない', async () => {
  await removeTree(join(root, 'none'));
});
