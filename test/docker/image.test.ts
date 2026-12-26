import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const image = 'backlog-agent-runner-base';

function runArguments(command: string[], options: string[] = [], from = image) {
  return [
    'run', '--rm', '--name', `image-test-${randomUUID()}`,
    '--user', '12345:12345', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...options, from, ...command,
  ];
}

async function dockerRun(command: string[], options: string[] = [], from = image) {
  const { stdout } = await run('docker', runArguments(command, options, from));
  return stdout;
}

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'image-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function buildTemporaryImage(t: TestContext, dockerfile: string, context: string): Promise<string> {
  const name = `backlog-agent-runner-test-${randomUUID()}`;
  await run('docker', ['build', '-f', join(root, dockerfile), '-t', name, context], { maxBuffer: 64 * 1024 * 1024 });
  t.after(() => run('docker', ['rmi', name]));
  return name;
}

async function listToolsInContainer() {
  const { mcpServers } = JSON.parse(await dockerRun(['cat', '/opt/agent/mcp.json']));
  const { command, args } = mcpServers['backlog-agent-runner'];
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: 'docker',
      args: runArguments([command, ...args], ['-i']),
      env: process.env as Record<string, string>,
    }),
  );
  try {
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name).sort();
  } finally {
    await client.close();
  }
}

describe('ベースイメージ', { concurrency: true }, () => {
  let fake: string;

  before(async () => {
    await run('docker', ['build', '-f', 'images/base/Dockerfile', '-t', image, '.'], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    });
    fake = await mkdtemp(join(tmpdir(), 'image-test-'));
    await writeFile(
      join(fake, 'claude'),
      `#!/bin/sh
printf '%s\\n' "$@"
echo '{"type":"result","subtype":"error_max_budget_usd","is_error":true}'
`,
    );
    await chmod(fake, 0o755);
    await chmod(join(fake, 'claude'), 0o755);
  });

  after(async () => {
    await rm(fake, { recursive: true, force: true });
  });

  test('登録のないユーザー番号でも Claude Code が起動する', async () => {
    assert.match(await dockerRun(['claude', '--version']), /2\.1\.358/);
  });

  test('MCP の設定からサーバーが起動し、2つのツールを返す', async () => {
    assert.deepEqual(await listToolsInContainer(), ['ask', 'submit']);
  });

  test('run-agent が共通ルールを渡して Claude Code を動かし、終了コードを返す', async () => {
    const script = 'mkdir -p /tmp/work/repo && PATH=/fake:$PATH AGENT_WORK_DIR=/tmp/work LLM_BUDGET_USD=5 run-agent';
    await assert.rejects(dockerRun(['sh', '-c', script], ['-v', `${fake}:/fake:ro`]), (error: any) => {
      assert.equal(error.code, 10);
      assert.match(error.stdout, /# 共通ルール/);
      return true;
    });
  });

  test('HOME に書けて、持ち主の違うリポジトリで Git が使える', async () => {
    const script = 'touch "$HOME/file" && git init -q /tmp/repo && git config --system --get safe.directory';
    assert.equal(await dockerRun(['sh', '-c', script]), '*\n');
  });

  test('エージェントは /opt/agent を書き換えられない', async () => {
    const script = 'find /opt/agent \\( -writable -o ! -user root \\) -print';
    assert.equal(await dockerRun(['sh', '-c', script]), '');
  });

  test('自分しか読めない権限のファイルから作っても、エージェントは /opt/agent を読めて、書けるのは root だけになる', async (t) => {
    const context = await temporaryDirectory(t);
    for (const path of ['.dockerignore', 'package.json', 'package-lock.json', 'src/container', 'src/shared', 'images/base']) {
      await cp(join(root, path), join(context, path), { recursive: true });
    }
    await run('chmod', ['-R', 'u=rwX,go=', context]);
    const built = await buildTemporaryImage(t, 'images/base/Dockerfile', context);
    const script = 'find /opt/agent \\( ! -readable -o -type d ! -executable -o ! -type l -perm /022 -o ! -user root \\) -print';
    assert.equal(await dockerRun(['sh', '-c', script], [], built), '');
  });

  test('Node.js のイメージで、npm ci が HOME に残したファイルを、エージェントが書き換えられる', async (t) => {
    const context = await temporaryDirectory(t);
    const project = { name: 'project', version: '1.0.0' };
    await writeFile(join(context, 'package.json'), JSON.stringify({
      ...project, scripts: { postinstall: 'mkdir -p "$HOME/.tool" && echo old > "$HOME/.tool/state"' },
    }));
    await writeFile(join(context, 'package-lock.json'), JSON.stringify({
      ...project, lockfileVersion: 3, requires: true, packages: { '': project },
    }));
    const built = await buildTemporaryImage(t, 'images/node/Dockerfile', context);
    const script = 'cat "$HOME/.tool/state" && echo new > "$HOME/.tool/state" && touch "$HOME/.tool/added"';
    assert.equal(await dockerRun(['sh', '-c', script], [], built), 'old\n');
  });
});
