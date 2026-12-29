import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exitCodeFor } from '../../src/container/run-agent.ts';

const runAgent = fileURLToPath(new URL('../../src/container/run-agent.ts', import.meta.url));
const commonRules = new URL('../../images/base/common-rules.md', import.meta.url);
const searchRules = new URL('../../images/base/project-search-rules.md', import.meta.url);

const success = JSON.stringify({ type: 'result', subtype: 'success', is_error: false });
const overBudget = JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true });

const fakeClaude = `#!${process.execPath}
const { writeFileSync } = require('node:fs');
writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
process.stdout.write(process.env.FAKE_CLAUDE_OUTPUT);
`;

async function runAgentWithFakeClaude({ files, output = [success], installed = true, projectSearch }: {
  files: Record<string, string>;
  output?: string[];
  installed?: boolean;
  projectSearch?: string;
}) {
  const root = await mkdtemp(join(tmpdir(), 'run-agent-'));
  try {
    const bin = join(root, 'bin');
    const repo = join(root, 'repo');
    const record = join(root, 'record.json');
    await Promise.all([bin, repo].map((directory) => mkdir(directory)));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(repo, name)), { recursive: true });
      await writeFile(join(repo, name), content);
    }
    if (installed) {
      await writeFile(join(bin, 'claude'), fakeClaude);
      await chmod(join(bin, 'claude'), 0o755);
    }
    const env = {
      PATH: bin,
      AGENT_WORK_DIR: root,
      LLM_BASE_URL: 'http://proxy:3129',
      LLM_BUDGET_USD: '5',
      ...(projectSearch && { PROJECT_SEARCH: projectSearch }),
      FAKE_CLAUDE_RECORD: record,
      FAKE_CLAUDE_OUTPUT: output.map((line) => `${line}\n`).join(''),
    };
    const { exitCode, stdout, stderr } = await new Promise<{ exitCode: unknown; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(process.execPath, [runAgent], { env }, (error, stdout, stderr) =>
          resolve({ exitCode: error ? error.code : 0, stdout, stderr }),
        );
      },
    );
    const received: { args: string[]; env: Record<string, string>; cwd: string } = installed
      ? JSON.parse(await readFile(record, 'utf8'))
      : { args: [], env: {}, cwd: '' };
    const systemPrompt = received.args[received.args.indexOf('--append-system-prompt') + 1] ?? '';
    return { exitCode, stdout, stderr, ...received, systemPrompt };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('最後の結果から終了コードを決める', () => {
  assert.equal(exitCodeFor({ subtype: 'success', is_error: false }), 0);
  assert.equal(exitCodeFor({ subtype: 'success', is_error: true }), 1);
  assert.equal(exitCodeFor({ subtype: 'error_max_budget_usd', is_error: true }), 10);
  assert.equal(exitCodeFor(undefined), 1);
});

test('上限と LLM の接続先を Claude Code に渡し、出力をそのまま流す', async () => {
  const run = await runAgentWithFakeClaude({ files: {} });
  assert.equal(run.exitCode, 0);
  assert.equal(run.args[run.args.indexOf('--max-budget-usd') + 1], '5');
  assert.equal(run.env.ANTHROPIC_BASE_URL, 'http://proxy:3129');
  assert.equal(run.env.ANTHROPIC_API_KEY, 'sent-by-proxy');
  assert.match(run.stdout, /"type":"result"/);
});

test('決めた引数で、リポジトリの中で Claude Code を起動する', async () => {
  const run = await runAgentWithFakeClaude({ files: {} });
  assert.deepEqual(run.args, [
    '-p', '/work/materials にある課題の依頼に取り組んでください。',
    '--append-system-prompt', await readFile(commonRules, 'utf8'),
    '--mcp-config', '/opt/agent/mcp.json',
    '--settings', '{"enableAllProjectMcpServers":true,"skipWebFetchPreflight":true,"attribution":{"commit":"","pr":""}}',
    '--max-budget-usd', '5',
    '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--dangerously-skip-permissions',
  ]);
  assert.match(run.cwd, /\/repo$/);
});

test('JSON でない行も流し、最後の result で終了コードを決める', async () => {
  const output = [success, 'JSON でない行', 'null', overBudget, '{"type":"system"}'];
  const run = await runAgentWithFakeClaude({ files: {}, output });
  assert.equal(run.exitCode, 10);
  assert.equal(run.stdout, output.map((line) => `${line}\n`).join(''));
});

test('result がなければ失敗にする', async () => {
  const run = await runAgentWithFakeClaude({ files: {}, output: ['{"type":"system"}'] });
  assert.equal(run.exitCode, 1);
});

test('claude を起動できなければ、理由を出して失敗にする', async () => {
  const run = await runAgentWithFakeClaude({ files: {}, installed: false });
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /claude を起動できません.*ENOENT/);
});

test('AGENTS.md は Claude Code が自分で読むので、システムプロンプトには共通ルールだけを入れる', async () => {
  const run = await runAgentWithFakeClaude({ files: { 'AGENTS.md': '独自の決まり' } });
  assert.equal(run.systemPrompt, await readFile(commonRules, 'utf8'));
});

test('調べられるプロジェクトでは、共通ルールに続けて、調べることについてのルールを渡す', async () => {
  const run = await runAgentWithFakeClaude({ files: {}, projectSearch: 'true' });
  assert.equal(run.systemPrompt, `${await readFile(commonRules, 'utf8')}\n${await readFile(searchRules, 'utf8')}`);
  assert.equal(run.env.PROJECT_SEARCH, 'true');
});

test('調べられないプロジェクトでは、共通ルールだけを渡す', async () => {
  const run = await runAgentWithFakeClaude({ files: {}, projectSearch: 'false' });
  assert.equal(run.systemPrompt, await readFile(commonRules, 'utf8'));
});
