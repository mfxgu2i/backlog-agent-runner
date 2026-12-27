import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeVersionProblem, REQUIRED_NODE_MAJOR } from '../../src/node-version.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cli-'));
});
afterEach(() => rm(home, { recursive: true, force: true }));

function runCli(...args: string[]): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, HOME: home } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

for (const args of [[], ['serve'], ['service'], ['start', 'extra']]) {
  test(`引数が「${args.join(' ')}」なら、使い方を示して終了コード1で終わる`, async () => {
    const { code, stderr } = await runCli(...args);
    assert.equal(code, 1);
    assert.match(stderr, /^使い方[\s\S]* init[\s\S]* start[\s\S]* service install[\s\S]* service status[\s\S]* service uninstall/);
  });
}

test('start は、ホームの下の設定を読み、失敗した理由を時刻付きで標準エラーに出す', async () => {
  const { code, stderr } = await runCli('start');
  assert.equal(code, 1);
  assert.match(stderr, /^\d{4}-\d\d-\d\dT/);
  assert.ok(stderr.includes(join(home, '.backlog-agent-runner', 'config.yaml')), stderr);
});

test('init は、端末でなければ、理由を示して終わる', async () => {
  const { code, stderr } = await runCli('init');
  assert.equal(code, 1);
  assert.match(stderr, /ターミナルで実行してください/);
});

for (const args of [['service', 'install'], ['service', 'status']]) {
  test(`${args.join(' ')} は、設定がなければ、作り方を示して終わる`, async () => {
    const { code, stderr } = await runCli(...args);
    assert.equal(code, 1);
    assert.match(stderr, /^\S+ - error 設定ファイルが見つかりません[\s\S]*backlog-agent-runner init/);
  });
}

test('service status は、API キーがなくても状態を示す', async () => {
  await mkdir(join(home, '.backlog-agent-runner'));
  await copyFile('config.example.yaml', join(home, '.backlog-agent-runner', 'config.yaml'));
  const { code, stdout, stderr } = await runCli('service', 'status');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /BACKLOG-AGENT-RUNNER[\s\S]*\$ service サービスは登録されていません/);
});

test('Node.js の版が足りなければ、必要な版を示す', () => {
  assert.match(nodeVersionProblem('24.9.0') ?? '', /26[\s\S]*24\.9\.0/);
  assert.equal(nodeVersionProblem('26.0.0'), undefined);
  assert.equal(nodeVersionProblem('27.1.0'), undefined);
});

test('必要な Node.js の版が、package.json とそろっている', () => {
  const { engines } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(engines.node, `>=${REQUIRED_NODE_MAJOR}`);
});
