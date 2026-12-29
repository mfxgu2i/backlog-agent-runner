import { createContainer, removeContainer, runContainer, type ContainerOptions, type ContainerResult } from './container.ts';
import { docker, dockerIntoLog, linesOf } from './docker.ts';
import { messageOf } from './error-message.ts';

const ALWAYS_ALLOWED_HOSTS = ['registry.npmjs.org'];
const MEMORY_GB = 0.5;
const PROXY_URL = 'http://proxy:3128';
const RELAY_URL = 'http://proxy:3129';
const DIRECT_HOSTS = 'proxy,localhost,127.0.0.1,::1';

export type ProxySettings = { image: string; allowedHosts: string[]; llmApiKey?: string };
export type ProxiedContainerOptions = Omit<ContainerOptions, 'network'> & { proxy: ProxySettings };

async function startProxy(
  name: string, label: string, { image, allowedHosts, llmApiKey }: ProxySettings,
): Promise<void> {
  await docker([
    'network', 'create', '--internal',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv6=isolated',
    '--label', label, name,
  ]);
  await createContainer({
    name, label, image, command: ['run-proxy'], mounts: [], network: 'bridge', memoryGb: MEMORY_GB,
    env: {
      ALLOWED_HOSTS: [...new Set([...ALWAYS_ALLOWED_HOSTS, ...allowedHosts])].join(' '),
      ...(llmApiKey && { LLM_API_KEY: llmApiKey }),
    },
  });
  await docker(['network', 'connect', '--alias', 'proxy', name, name]);
  await docker(['start', name]);
}

const proxyEnvironment = ({ llmApiKey }: ProxySettings): Record<string, string> => ({
  HTTP_PROXY: PROXY_URL, HTTPS_PROXY: PROXY_URL, http_proxy: PROXY_URL, https_proxy: PROXY_URL,
  NO_PROXY: DIRECT_HOSTS, no_proxy: DIRECT_HOSTS, NODE_USE_ENV_PROXY: '1',
  ...(llmApiKey && { LLM_BASE_URL: RELAY_URL }),
});

export async function runContainerBehindProxy(
  { proxy, ...container }: ProxiedContainerOptions, stopSignal?: AbortSignal,
): Promise<ContainerResult> {
  const { label, log } = container;
  const name = `${container.name}-proxy`;
  let logged: Promise<unknown> | undefined;

  const run = async () => {
    try {
      await startProxy(name, label, proxy);
      logged = dockerIntoLog(['logs', '--follow', name], log).catch((error: unknown) =>
        log.line(`プロキシの出力を読めません: ${messageOf(error)}`));
      await docker(['exec', name, 'timeout', '30', 'wait-for-proxy']);
    } catch (error) {
      throw new Error(`通信を制限するプロキシを用意できません: ${messageOf(error)}`, { cause: error });
    }
    return runContainer(
      { ...container, env: { ...container.env, ...proxyEnvironment(proxy) }, network: name }, stopSignal);
  };

  const [ended] = await Promise.allSettled([run()]);
  await removeContainer(name, ended);
  await logged;
  await docker(['network', 'rm', name]).catch((error: unknown) =>
    log.line(`ネットワーク ${name} を消せません: ${messageOf(error)}`));
  if (ended.status === 'rejected') throw ended.reason;
  return ended.value;
}

export async function removeLeftoverNetworks(label: string): Promise<void> {
  const ids = linesOf(await docker(['network', 'ls', '--quiet', '--filter', `label=${label}`]));
  if (ids.length > 0) await docker(['network', 'rm', ...ids]);
}
