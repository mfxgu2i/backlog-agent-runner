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

async function nodeProject(t: TestContext, scripts: Record<string, string> = {}): Promise<string> {
  const context = await temporaryDirectory(t);
  const project = { name: 'project', version: '1.0.0' };
  await writeFile(join(context, 'package.json'), JSON.stringify({ ...project, scripts }));
  await writeFile(join(context, 'package-lock.json'), JSON.stringify({
    ...project, lockfileVersion: 3, requires: true, packages: { '': project },
  }));
  return context;
}

async function listToolsInContainer(options: string[] = []) {
  const { mcpServers } = JSON.parse(await dockerRun(['cat', '/opt/agent/mcp.json']));
  const { command, args } = mcpServers['backlog-agent-runner'];
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: 'docker',
      args: runArguments([command, ...args], ['-i', ...options]),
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

  test('MCP の設定からサーバーが起動し、3つのツールを返す', async () => {
    assert.deepEqual(await listToolsInContainer(), ['ask', 'start', 'submit']);
  });

  test('調べられるプロジェクトでは、調べるツールとルールも渡す', async () => {
    const options = ['--env', 'PROJECT_SEARCH=true'];
    assert.deepEqual(await listToolsInContainer(options), ['ask', 'read_project', 'search_project', 'start', 'submit']);
    const script = 'mkdir -p /tmp/work/repo && PATH=/fake:$PATH AGENT_WORK_DIR=/tmp/work LLM_BUDGET_USD=5 run-agent';
    await assert.rejects(dockerRun(['sh', '-c', script], [...options, '-v', `${fake}:/fake:ro`]), (error: any) => {
      assert.match(error.stdout, /# 作業ルール[^]*\n## プロジェクト内の課題とドキュメント\n/);
      return true;
    });
  });

  test('run-agent が作業ルールを渡して Claude Code を動かし、終了コードを返す', async () => {
    const script = 'mkdir -p /tmp/work/repo && PATH=/fake:$PATH AGENT_WORK_DIR=/tmp/work LLM_BUDGET_USD=5 run-agent';
    await assert.rejects(dockerRun(['sh', '-c', script], ['-v', `${fake}:/fake:ro`]), (error: any) => {
      assert.equal(error.code, 10);
      assert.match(error.stdout, /# 作業ルール/);
      return true;
    });
  });

  test('登録のないユーザー番号でも、run-agent で Claude Code が作業を始める', async () => {
    const script = 'mkdir -p /tmp/work/repo && run-agent | grep -m1 \'"subtype":"init"\'';
    const env = ['AGENT_WORK_DIR=/tmp/work', 'LLM_BUDGET_USD=1', 'LLM_BASE_URL=http://proxy:3129', 'CLAUDE_CODE_MAX_RETRIES=0'];
    const options = ['--network', 'none', ...env.flatMap((each) => ['--env', each])];
    assert.equal(JSON.parse(await dockerRun(['sh', '-c', script], options)).cwd, '/tmp/work/repo');
  });

  test('HOME に書けて、持ち主の違うリポジトリで Git が使える', async () => {
    const script = 'touch "$HOME/file" && git init -q /tmp/repo && git config --system --get safe.directory';
    assert.equal(await dockerRun(['sh', '-c', script]), '*\n');
  });

  test('エージェントがよく使う file と python3 が入っている', async () => {
    assert.match(await dockerRun(['sh', '-c', 'file --brief /opt/agent/package.json && python3 -c "import json, struct; print(1)"']), /JSON[^]*\n1\n$/);
  });

  test('エージェントは /opt/agent を書き換えられない', async () => {
    const script = 'find /opt/agent \\( -writable -o ! -user root \\) -print';
    assert.equal(await dockerRun(['sh', '-c', script]), '');
  });

  test('自分しか読めない権限のファイルから作っても、エージェントは /opt/agent を読めて、書けるのは root だけになる', async (t) => {
    const context = await temporaryDirectory(t);
    for (const path of ['.dockerignore', 'package.json', 'npm-shrinkwrap.json', 'src/container', 'src/shared', 'images/base']) {
      await cp(join(root, path), join(context, path), { recursive: true });
    }
    await run('chmod', ['-R', 'u=rwX,go=', context]);
    const built = await buildTemporaryImage(t, 'images/base/Dockerfile', context);
    const script = 'find /opt/agent \\( ! -readable -o -type d ! -executable -o ! -type l -perm /022 -o ! -user root \\) -print';
    assert.equal(await dockerRun(['sh', '-c', script], [], built), '');
  });

  test('PATH の Node.js が使えなくても、run-agent と MCP のサーバーは専用の Node.js で動く', async (t) => {
    const broken = await temporaryDirectory(t);
    await writeFile(join(broken, 'node'), '#!/bin/sh\nexit 99\n');
    await chmod(broken, 0o755);
    await chmod(join(broken, 'node'), 0o755);
    const options = ['-v', `${broken}:/broken:ro`, '-v', `${fake}:/fake:ro`, '--env', 'PATH=/broken:/fake:/usr/local/bin:/usr/bin:/bin'];
    const script = 'mkdir -p /tmp/work/repo && AGENT_WORK_DIR=/tmp/work LLM_BUDGET_USD=5 run-agent';
    await assert.rejects(dockerRun(['node', '--version'], options), { code: 99 });
    await assert.rejects(dockerRun(['sh', '-c', script], options), { code: 10 });
    assert.deepEqual(await listToolsInContainer(options), ['ask', 'start', 'submit']);
  });

  test('Node.js の見本で、版が変わり、npm ci が HOME に残したファイルを、エージェントが書き換えられる', async (t) => {
    const context = await nodeProject(t, {
      postinstall: 'mkdir -p "$HOME/.tool" && node --version > "$HOME/.tool/state"',
    });
    const built = await buildTemporaryImage(t, 'images/examples/node/Dockerfile', context);
    const script = 'cat "$HOME/.tool/state" && echo new > "$HOME/.tool/state" && touch "$HOME/.tool/added" && npm --version';
    assert.match(await dockerRun(['sh', '-c', script], [], built), /^v22\.\S+\n\d+\./);
  });

  test('Chromium の見本で、ページの画像を撮れる', async (t) => {
    const example = 'images/examples/chromium';
    const built = await buildTemporaryImage(t, `${example}/Dockerfile`, join(root, example));
    const script = 'chromium --headless --no-sandbox --screenshot=/tmp/page.png "data:text/html,<h1>ok</h1>" && test -s /tmp/page.png';
    await dockerRun(['sh', '-c', script], [], built);
  });

  test('PHP の見本で、Composer が動く', async (t) => {
    const example = 'images/examples/php';
    const built = await buildTemporaryImage(t, `${example}/Dockerfile`, join(root, example));
    const script = 'mkdir /tmp/project && cd /tmp/project && echo "{}" > composer.json && composer install && test -d vendor && php --version';
    assert.match(await dockerRun(['sh', '-c', script], [], built), /PHP 8\./);
  });
});
