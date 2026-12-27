import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { appendFile, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ATTACHMENTS = '/work/materials/attachments';
const RESPONSE_WAIT_MS = 30_000;
const llmKey = process.env.LLM_API_KEY!;

const { values } = parseArgs({ options: { 'mcp-config': { type: 'string' } }, strict: false });

function finish(subtype: string, isError: boolean): void {
  console.log(JSON.stringify({ type: 'result', subtype, is_error: isError }));
}

async function connectAndStart(): Promise<Client> {
  const client = await connect();
  await call(client, 'start', {});
  return client;
}

async function connect(): Promise<Client> {
  const { mcpServers } = JSON.parse(await readFile(values['mcp-config'] as string, 'utf8'));
  const [server] = Object.values(mcpServers) as [{ command: string; args: string[] }];
  const client = new Client({ name: 'fake-claude', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ ...server, env: process.env as Record<string, string> }));
  const { tools } = await client.listTools();
  const lookups = process.env.PROJECT_SEARCH === 'true' ? ['read_project', 'search_project'] : [];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...lookups, 'ask', 'start', 'submit'].sort());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result.content));
  return (result.content as [{ text: string }])[0].text;
}

async function commit(): Promise<void> {
  const names = await readdir(ATTACHMENTS);
  const attachments = await Promise.all(names.map(async (name) =>
    ({ name, content: await readFile(`${ATTACHMENTS}/${name}`, 'utf8') })));
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => !value?.includes(llmKey)));
  await writeFile('seen.json', JSON.stringify({
    attachments, env, llmKeyHash: hash('sha256', llmKey), utcOffsetMinutes: new Date().getTimezoneOffset(),
  }));
  await appendFile('work.txt', `${randomUUID()}\n`);
  execFileSync('git', ['add', 'seen.json', 'work.txt']);
  execFileSync('git', ['commit', '--quiet', '-m', 'work']);
}

async function requestDirectly(request: { tool: string; arguments: unknown }): Promise<{ accepted: boolean; message: string }> {
  const name = `${randomUUID()}.json`;
  await writeFile(`/work/requests/${name}.tmp`, JSON.stringify(request));
  await rename(`/work/requests/${name}.tmp`, `/work/requests/${name}`);
  let response: string | undefined;
  const deadline = Date.now() + RESPONSE_WAIT_MS;
  while (response === undefined) {
    assert.ok(Date.now() < deadline, `要求への応答を待っても届きません: /work/responses/${name}`);
    await sleep(100);
    response = await readFile(`/work/responses/${name}`, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  }
  return JSON.parse(response);
}

const runForever = () => new Promise(() => setInterval(() => {}, 1000));

const submission = { title: '件名', description: '説明', report: '作業しました。', openItems: [] };

const scenarios: Record<string, () => Promise<void>> = {
  async lookUp() {
    const client = await connect();
    const index = await readFile('/work/materials/documents.md', 'utf8');
    const results = await call(client, 'search_project', { keyword: '湯めぐり' });
    const issueKey = /^- (\S+-\d+) /m.exec(results)![1]!;
    const documentId = /^- ([0-9a-f]{32}) /m.exec(results)![1]!;
    assert.ok(index.includes(documentId));
    const past = await call(client, 'read_project', { id: issueKey });
    const document = await call(client, 'read_project', { id: documentId });
    await call(client, 'start', {});
    await commit();
    await call(client, 'submit', { ...submission, report: `${past}\n${document}` });
    await client.close();
  },
  async lookUpDirectly() {
    const client = await connect();
    assert.ok(!(await readdir('/work/materials')).includes('documents.md'));
    const { accepted, message } = await requestDirectly({ tool: 'search_project', arguments: { keyword: '湯めぐり' } });
    assert.equal(accepted, false);
    await call(client, 'start', {});
    await commit();
    await call(client, 'submit', { ...submission, report: message });
    await client.close();
  },
  async submit() {
    console.log(`キーは ${llmKey}`);
    console.error(`キーは ${llmKey}`);
    const client = await connectAndStart();
    await commit();
    await call(client, 'submit', {
      title: `件名 ${llmKey}`, description: `説明 ${llmKey}`, report: `作業しました。${llmKey}`, openItems: [`確認 ${llmKey}`],
    });
    await client.close();
  },
  async commitKey() {
    const client = await connectAndStart();
    await commit();
    await writeFile('settings.json', JSON.stringify({ apiKey: llmKey }));
    execFileSync('git', ['add', 'settings.json']);
    execFileSync('git', ['commit', '--quiet', '-m', 'settings']);
    execFileSync('git', ['rm', '--quiet', 'settings.json']);
    execFileSync('git', ['commit', '--quiet', '-m', 'remove']);
    await call(client, 'submit', submission);
    await client.close();
  },
  async ask() {
    const client = await connect();
    await call(client, 'ask', { question: '祝日も同じですか。' });
    await client.close();
  },
  async askAfterStart() {
    const client = await connectAndStart();
    await commit();
    await call(client, 'ask', { question: '画像も差し替えますか。' });
    await client.close();
  },
  async submitBeforeStart() {
    const client = await connect();
    await commit();
    const rejected = await client.callTool({ name: 'submit', arguments: submission });
    assert.ok(rejected.isError, '着手を伝えていないのに受け付けられました');
    assert.match(JSON.stringify(rejected.content), /start/);
    await call(client, 'start', {});
    await call(client, 'submit', submission);
    await client.close();
  },
  async noCommit() {
    const client = await connectAndStart();
    await call(client, 'submit', submission);
    await client.close();
  },
  async forgetCommitThenSubmit() {
    const client = await connectAndStart();
    await commit();
    await writeFile('忘れた変更.txt', '');
    const rejected = await client.callTool({ name: 'submit', arguments: submission });
    assert.ok(rejected.isError, 'コミットし忘れた変更があるのに受け付けられました');
    assert.match(JSON.stringify(rejected.content), /忘れた変更\.txt/);
    execFileSync('git', ['add', '忘れた変更.txt']);
    execFileSync('git', ['commit', '--quiet', '-m', 'forgotten']);
    await call(client, 'submit', submission);
    await client.close();
  },
  async commitAfterSubmit() {
    const client = await connectAndStart();
    await commit();
    await call(client, 'submit', submission);
    await sleep(2000);
    await commit();
    await runForever();
  },
  async endless() {
    await connectAndStart();
    console.log('終わらない作業を始めます');
    await runForever();
  },
  async budget() {
    finish('error_max_budget_usd', true);
  },
};

const issue = await readFile('/work/materials/issue.md', 'utf8');
const name = /^筋書き: (\w+)$/m.exec(issue)?.[1] ?? '';
const scenario = scenarios[name];
assert.ok(scenario, `筋書きがありません: ${name}`);
await scenario();
if (name !== 'budget') finish('success', false);
