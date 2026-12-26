import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadSettings } from '../../src/daemon/settings.ts';

const BACKLOG = 'BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY';
const LLM = 'BACKLOG_AGENT_RUNNER_LLM_API_KEY';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'settings-'));
  await copyFile('config.example.yaml', join(directory, 'config.yaml'));
});

afterEach(() => rm(directory, { recursive: true, force: true }));

test('.env の値を、同じ名前の環境変数より優先し、ほかの値も env に入れる', async () => {
  await writeFile(join(directory, '.env'), `${BACKLOG}=from-file\n${LLM}=llm\nGIT_SSH_COMMAND=ssh -i '/a b/key'\n`);
  const env: NodeJS.ProcessEnv = { [BACKLOG]: 'from-shell', HOME: '/home/user' };
  const settings = await loadSettings(directory, env);
  assert.equal(settings.directory, directory);
  assert.equal(settings.config.backlog.host, 'example.backlog.jp');
  assert.equal(settings.backlogApiKey, 'from-file');
  assert.equal(settings.llmApiKey, 'llm');
  assert.equal(env.GIT_SSH_COMMAND, "ssh -i '/a b/key'");
  assert.equal(env.HOME, '/home/user');
});

test('.env がなければ、環境変数から読む', async () => {
  const settings = await loadSettings(directory, { [BACKLOG]: 'b', [LLM]: 'l' });
  assert.deepEqual([settings.backlogApiKey, settings.llmApiKey], ['b', 'l']);
});

test('.env で空にした値は、環境変数で補わずに失敗する', async () => {
  await writeFile(join(directory, '.env'), `${BACKLOG}=\n${LLM}=l\n`);
  await assert.rejects(loadSettings(directory, { [BACKLOG]: 'from-shell' }), new RegExp(BACKLOG));
});

test('.env を読めなければ、環境変数だけで進めずに失敗する', async () => {
  await mkdir(join(directory, '.env'));
  await assert.rejects(loadSettings(directory, { [BACKLOG]: 'b', [LLM]: 'l' }), /EISDIR/);
});

test('設定ファイルがなければ、場所と init を示して失敗する', async () => {
  await rm(join(directory, 'config.yaml'));
  await assert.rejects(loadSettings(directory, {}), (error: Error) =>
    error.message.includes(join(directory, 'config.yaml')) && error.message.includes('backlog-agent-runner init'));
});
