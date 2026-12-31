import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { USAGE_LIMIT_EXIT_CODE } from '../shared/exchange.ts';

type Result = { subtype: string; is_error: boolean };

export function exitCodeFor(lastResult: Result | undefined): number {
  if (lastResult?.subtype === 'error_max_budget_usd') return USAGE_LIMIT_EXIT_CODE;
  return lastResult && !lastResult.is_error ? 0 : 1;
}

function parseResult(line: string): Result | undefined {
  try {
    const message = JSON.parse(line);
    return message?.type === 'result' ? message : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const readRules = (name: string) => readFileSync(new URL(`../../images/base/${name}`, import.meta.url), 'utf8');

function main() {
  const repo = join(process.env.AGENT_WORK_DIR ?? '/work', 'repo');
  const rules = [
    readRules('system-prompt.md'),
    ...(process.env.PROJECT_SEARCH === 'true' ? [readRules('project-search-prompt.md')] : []),
  ].join('\n');
  const claude = spawn(
    'claude',
    [
      '-p', '/work/materials にある課題の依頼に取り組んでください。',
      '--append-system-prompt', rules,
      '--mcp-config', '/opt/agent/mcp.json',
      '--settings', '{"enableAllProjectMcpServers":true,"skipWebFetchPreflight":true,"attribution":{"commit":"","pr":""}}',
      '--max-budget-usd', process.env.LLM_BUDGET_USD!,
      '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--dangerously-skip-permissions',
    ],
    {
      cwd: repo,
      env: { ...process.env, ANTHROPIC_BASE_URL: process.env.LLM_BASE_URL, ANTHROPIC_API_KEY: 'sent-by-proxy' },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );

  let lastResult: Result | undefined;
  createInterface({ input: claude.stdout }).on('line', (line) => {
    process.stdout.write(`${line}\n`);
    lastResult = parseResult(line) ?? lastResult;
  });
  claude.on('error', (error) => console.error(`claude を起動できません: ${error.message}`));
  claude.on('close', () => {
    process.exitCode = exitCodeFor(lastResult);
  });
}

if (import.meta.main) main();
