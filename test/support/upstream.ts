import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { baseImage } from '../../src/daemon/images.ts';
import { until } from './until.ts';

const execFileAsync = promisify(execFile);
const nodeImage = 'node:26-trixie-slim';
const serverScript = fileURLToPath(new URL('./upstream-server.ts', import.meta.url));

async function docker(...args: string[]): Promise<string> {
  const { stdout, stderr } = await execFileAsync('docker', args);
  return args[0] === 'logs' ? stdout + stderr : stdout.trim();
}

export async function startProxyWithUpstream(t: TestContext, {
  allowedHosts, llmApiKey, usesRealDns = false, isUpstreamPublic = false,
}: { allowedHosts: string[]; llmApiKey?: string; usesRealDns?: boolean; isUpstreamPublic?: boolean }) {
  const id = randomUUID();
  const [upstream, proxy, isolated, publicNetwork] = ['upstream', 'proxy', 'isolated', 'public'].map((each) => `squid-test-${each}-${id}`) as
    [string, string, string, string];
  const outside = isUpstreamPublic ? publicNetwork : 'bridge';
  const directory = await mkdtemp(join(tmpdir(), 'squid-test-'));
  t.after(async () => {
    await docker('rm', '--force', upstream, proxy);
    const names = await docker('network', 'ls', '--format', '{{.Name}}', '--filter', `name=${id}`);
    if (names) await docker('network', 'rm', ...names.split('\n'));
    await rm(directory, { recursive: true });
  });

  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=api.anthropic.com',
    '-addext', 'subjectAltName=DNS:api.anthropic.com', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
  ]);
  if (isUpstreamPublic) {
    await docker('network', 'create', '--subnet', `11.${randomInt(256)}.${randomInt(256)}.0/24`, publicNetwork);
  }
  await docker('network', 'create', '--internal',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv6=isolated', isolated);

  const addressOf = (name: string) =>
    docker('inspect', '--format', `{{(index .NetworkSettings.Networks "${outside}").IPAddress}}`, name);
  await docker('run', '--detach', '--name', upstream, '--network', outside,
    '--volume', `${serverScript}:/server.ts:ro`, '--volume', `${directory}:/certificate:ro`, nodeImage, 'node', '/server.ts');
  await until(async () => (await docker('logs', upstream)).includes('ready'));
  const upstreamAddress = await addressOf(upstream);

  await docker('create', '--init', '--name', proxy, '--network', outside,
    '--user', `${process.getuid!()}:${process.getgid!()}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '0.5g', '--pids-limit', '4096',
    ...(usesRealDns ? [] : [
      '--dns', upstreamAddress, '--add-host', `api.anthropic.com:${upstreamAddress}`,
      '--volume', `${join(directory, 'cert.pem')}:/etc/ssl/certs/ca-certificates.crt:ro`,
    ]),
    '--env', `ALLOWED_HOSTS=${allowedHosts.join(' ')}`, ...(llmApiKey ? ['--env', `LLM_API_KEY=${llmApiKey}`] : []),
    baseImage, 'run-proxy');
  await docker('network', 'connect', '--alias', 'proxy', isolated, proxy);
  await docker('start', proxy);
  await docker('exec', proxy, 'timeout', '30', 'wait-for-proxy');

  return {
    runClient: (script: string) => docker('run', '--rm', '--network', isolated,
      '--env', 'HTTPS_PROXY=http://proxy:3128', '--env', 'NO_PROXY=proxy', '--env', 'NODE_USE_ENV_PROXY=1',
      nodeImage, 'node', '--input-type=module', '--eval', script),
    proxyLog: () => docker('logs', proxy),
    upstreamLog: () => docker('logs', upstream),
    proxyAddressOnBridge: await addressOf(proxy),
  };
}

export const runOnBridge = (script: string) =>
  docker('run', '--rm', nodeImage, 'node', '--input-type=module', '--eval', script);
