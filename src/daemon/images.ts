import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { packageRoot, packageVersion } from '../package-root.ts';
import { docker, dockerBuild } from './docker.ts';
import { messageOf } from './error-message.ts';
import { ifExists } from './files.ts';
import { ENV_FILE, type Settings } from './settings.ts';

const BASE_REPOSITORY = 'backlog-agent-runner-base';
const PROJECT_REPOSITORY = 'backlog-agent-runner-project';

export const baseImage = `${BASE_REPOSITORY}:${packageVersion}`;

type Build = { tag: string; dockerfile: string; context: string; options?: string[] };

async function build({ tag, dockerfile, context, options = [] }: Build) {
  await dockerBuild([...options, '--tag', tag, '--file', dockerfile, context]).catch((error: unknown) => {
    throw new Error(`イメージ ${tag} のビルドに失敗しました: ${messageOf(error)}`, { cause: error });
  });
}

async function imageId(name: string): Promise<string | undefined> {
  const [id] = (await docker(['image', 'ls', '--quiet', '--no-trunc', name])).split('\n');
  return id || undefined;
}

async function builtImageId(name: string): Promise<string> {
  const id = await imageId(name);
  if (!id) throw new Error(`ビルドしたイメージ ${name} が見つかりません`);
  return id;
}

export async function assertImageExists(id: string): Promise<void> {
  await docker(['image', 'inspect', '--format', '{{.Id}}', id]);
}

const baseBuild: Build = {
  tag: baseImage, dockerfile: join(packageRoot, 'images', 'base', 'Dockerfile'), context: packageRoot,
};

export function buildBaseImage(): Promise<void> {
  return build(baseBuild);
}

export async function prepareBaseImage(): Promise<string> {
  const existing = await imageId(baseImage);
  if (existing) return existing;
  // キャッシュを使うと、版を上げても、修正の入っていない古い Squid が残る
  await build({ ...baseBuild, options: ['--pull', '--no-cache'] });
  return builtImageId(baseImage);
}

function contains(directory: string, path: string): boolean {
  const steps = relative(directory, path);
  return !isAbsolute(steps) && steps.split(sep)[0] !== '..';
}

async function assertEnvFileStaysOut(contexts: Map<string, string>, directory: string): Promise<void> {
  const envFile = await ifExists(realpath(join(directory, ENV_FILE)));
  if (!envFile) return;
  for (const [key, context] of contexts) {
    if (!contains(await realpath(context), envFile)) continue;
    throw new Error(
      `${key} の Dockerfile は、.env（${envFile}）が入らないディレクトリに置いてください。現在の場所では、API キーがイメージに含まれるおそれがあります`,
    );
  }
}

export async function prepareImages(
  { directory, config }: Pick<Settings, 'directory' | 'config'>,
): Promise<{ base: string; projects: Map<string, string> }> {
  const dockerfiles = new Map<string, string>();
  for (const { key, dockerfile } of config.projects) {
    if (dockerfile) dockerfiles.set(key, resolve(directory, dockerfile));
  }
  await assertEnvFileStaysOut(new Map([...dockerfiles].map(([key, path]) => [key, dirname(path)])), directory);

  const base = await prepareBaseImage();
  await docker(['tag', baseImage, `${BASE_REPOSITORY}:latest`]);

  const projects = new Map<string, string>();
  for (const { key } of config.projects) {
    const dockerfile = dockerfiles.get(key);
    if (!dockerfile) {
      projects.set(key, base);
      continue;
    }
    const tag = `${PROJECT_REPOSITORY}:${key}`;
    await build({ tag, dockerfile, context: dirname(dockerfile) });
    projects.set(key, await builtImageId(tag));
  }
  return { base, projects };
}
