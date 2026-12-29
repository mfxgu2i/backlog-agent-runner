import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { ContainerNotRemovedError } from '../../src/daemon/container.ts';
import { removeLeftoverNetworks, runContainerBehindProxy, type ProxySettings } from '../../src/daemon/proxy.ts';
import { RequestLog } from '../../src/daemon/request-log.ts';

const KEY = 'sk-test-0123456789';
const originalPath = process.env.PATH;
const fakeDocker = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify({ args, env: process.env }) + '\\n');
const failing = __dirname + '/failing';
if (fs.existsSync(failing) && new RegExp(fs.readFileSync(failing, 'utf8')).test(args.join(' '))) {
  console.error('わざと失敗');
  process.exit(1);
}
if (args[0] === 'inspect') console.log(JSON.stringify({ Status: 'exited', ExitCode: 3, Error: '' }));
if (args[0] === 'logs') console.log('key=${KEY}');
if (args[0] === 'network' && args[1] === 'ls' && args.at(-1) === 'label=mine') console.log('first\\nsecond');
`;

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'proxy-'));
  await writeFile(join(directory, 'docker'), fakeDocker, { mode: 0o755 });
  process.env.PATH = `${directory}${delimiter}${originalPath}`;
});
afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(directory, { recursive: true });
});

const failOn = (pattern: string) => writeFile(join(directory, 'failing'), pattern);
const readLog = () => readFile(join(directory, 'log'), 'utf8');

async function calls(): Promise<{ args: string[]; env: Record<string, string> }[]> {
  return (await readFile(join(directory, 'calls'), 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
}
const commands = async () => (await calls()).map(({ args }) => args.join(' '));
const created = async (command: string) => (await calls()).find(({ args }) => args[0] === 'create' && args.at(-1) === command);
const passedTo = ({ args, env }: { args: string[]; env: Record<string, string> }) => Object.fromEntries(
  args.flatMap((each, index) => (args[index - 1] === '--env' && !each.includes('=') ? [[each, env[each]]] : [])));

const run = (proxy: Partial<ProxySettings> = {}) => runContainerBehindProxy({
  name: 'work', label: 'mine', image: 'project-image', command: ['run-agent'], mounts: [{ source: '/a', target: '/b', readOnly: true }],
  env: { GIVEN: 'value' }, memoryGb: 6, timeoutMs: 60_000, log: new RequestLog(join(directory, 'log'), KEY),
  proxy: { image: 'base-image', allowedHosts: [], llmApiKey: KEY, ...proxy },
});

test('ネットワークとプロキシを用意してからコンテナを動かし、逆の順に消す', async () => {
  assert.deepEqual(await run(), { exitCode: 3, timedOut: false, outputTail: '' });
  const [network, proxy, ...rest] = await commands();
  assert.equal(network, [
    'network create --internal', '--opt com.docker.network.bridge.gateway_mode_ipv4=isolated',
    '--opt com.docker.network.bridge.gateway_mode_ipv6=isolated', '--label mine work-proxy',
  ].join(' '));
  assert.match(proxy!, /^create .*--name work-proxy --label mine --network bridge .*--cap-drop ALL .*--memory 0\.5g .* base-image run-proxy$/);
  assert.doesNotMatch(proxy!, /--mount/);
  const withoutLogs = rest.filter((each) => each !== 'logs --follow work-proxy');
  assert.equal(withoutLogs.length, rest.length - 1);
  assert.match(withoutLogs[3]!, /^create .*--name work --label mine --network work-proxy .*--memory 6g .* project-image run-agent$/);
  assert.deepEqual(withoutLogs.toSpliced(3, 1), [
    'network connect --alias proxy work-proxy work-proxy', 'start work-proxy', 'exec work-proxy timeout 30 wait-for-proxy',
    'start --attach work', 'inspect --format {{json .State}} work', 'rm --force work',
    'rm --force work-proxy', 'network rm work-proxy',
  ]);
});

test('API キーは、プロキシの環境変数にだけ渡し、引数には出さない', async () => {
  await run();
  const holders = (await calls()).filter(({ env }) => Object.values(env).some((value) => value.includes(KEY)));
  assert.deepEqual(holders.map(({ args }) => args.at(-1)), ['run-proxy']);
  assert.ok((await commands()).every((each) => !each.includes(KEY)));
  assert.deepEqual(passedTo((await created('run-proxy'))!), { ALLOWED_HOSTS: 'registry.npmjs.org', LLM_API_KEY: KEY });
  const url = 'http://proxy:3128';
  const direct = 'proxy,localhost,127.0.0.1,::1';
  assert.deepEqual(passedTo((await created('run-agent'))!), {
    GIVEN: 'value', HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
    NO_PROXY: direct, no_proxy: direct, NODE_USE_ENV_PROXY: '1', LLM_BASE_URL: 'http://proxy:3129',
  });
});

test('API キーがなければ、中継の URL も渡さない', async () => {
  await run({ llmApiKey: undefined });
  assert.ok(!('LLM_API_KEY' in passedTo((await created('run-proxy'))!)));
  assert.ok(!('LLM_BASE_URL' in passedTo((await created('run-agent'))!)));
});

test('許可する通信先は、npm の取得元に allowedHosts を加え、重なりを除いたものにする', async () => {
  await run({ allowedHosts: ['example.com', 'registry.npmjs.org'] });
  assert.equal(passedTo((await created('run-proxy'))!).ALLOWED_HOSTS, 'registry.npmjs.org example.com');
});

for (const failing of ['^network create', 'run-proxy$', '^network connect', '^start work-proxy', '^exec']) {
  test(`用意の途中（${failing}）で失敗したら、コンテナを作らず、片付けて失敗にする`, async () => {
    await failOn(failing);
    await assert.rejects(run(), /^Error: 通信を制限するプロキシを用意できません: .*わざと失敗/);
    assert.equal(await created('run-agent'), undefined);
    assert.deepEqual((await commands()).filter((each) => !each.startsWith('logs')).slice(-2), ['rm --force work-proxy', 'network rm work-proxy']);
  });
}

test('プロキシを消せなければ、専用の例外で失敗にする', async () => {
  await failOn('^rm --force work-proxy');
  await assert.rejects(run(), (error: Error) =>
    error instanceof ContainerNotRemovedError && /コンテナ work-proxy を消せません/.test(error.message));
});

test('ネットワークを消せなくても、結果を返し、理由をログに残す', async () => {
  await failOn('^network rm');
  assert.equal((await run()).exitCode, 3);
  assert.match(await readLog(), /Z ネットワーク work-proxy を消せません: .*わざと失敗/);
});

test('プロキシの出力をログに書き、API キーを伏せる', async () => {
  await run();
  assert.equal(await readLog(), 'key=***\n');
});

test('残ったネットワークのうち、同じラベルのものだけを消す', async () => {
  await removeLeftoverNetworks('mine');
  await removeLeftoverNetworks('others');
  assert.deepEqual(await commands(), [
    'network ls --quiet --filter label=mine', 'network rm first second', 'network ls --quiet --filter label=others',
  ]);
});
