import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../src/daemon/config.ts';
import { baseImage, prepareImages } from '../../src/daemon/images.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { failBuilds, hangBuilds, installFakeDocker } from '../support/fake-docker.ts';
import { project } from '../support/fixtures.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const originalPath = process.env.PATH;

let root: string;
let binDir: string;
let directory: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'images-')));
  binDir = join(root, 'bin');
  directory = join(root, 'home', 'runner');
  await mkdir(binDir);
  await mkdir(join(directory, 'site'), { recursive: true });
  await writeFile(join(directory, '.env'), 'KEY=value\n');
  await installFakeDocker(binDir);
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await removeTree(root);
});

const configWith = (...projects: Config['projects']): Config => ({
  backlog: { host: 'example.backlog.jp' }, dataDir: join(root, 'data'), pollSeconds: 60,
  limits: { workMinutes: 60, verifyMinutes: 15, usd: 5, memoryGb: 6 }, projects,
});
const withDockerfile = (dockerfile: string) => configWith({ ...project, dockerfile });

async function calls(): Promise<string[][]> {
  const text = await readFile(join(binDir, 'calls'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
const builds = async () => (await calls()).filter(([name]) => name === 'build');

test('ベースイメージは、いまの版がなければビルドし、次からはビルドしない', async () => {
  const first = await prepareImages({ directory, config: configWith(project) });
  const second = await prepareImages({ directory, config: configWith(project) });

  assert.deepEqual(await builds(), [[
    'build', '--pull', '--no-cache', '--tag', baseImage,
    '--file', join(repositoryRoot, 'images/base/Dockerfile'), repositoryRoot,
  ]]);
  assert.equal(first.base, `id-of-${baseImage}`);
  assert.deepEqual([...first.projects], [['PROJ', `id-of-${baseImage}`]]);
  assert.deepEqual(second, first);
});

test('プロジェクトのイメージをビルドする前に、FROM に書く名前を、いまの版に付け直す', async () => {
  await prepareImages({ directory, config: withDockerfile('site/Dockerfile') });
  await prepareImages({ directory, config: withDockerfile('site/Dockerfile') });

  const tag = ['tag', baseImage, 'backlog-agent-runner-base:latest'];
  const names = (await calls()).map(([name]) => name);
  assert.deepEqual((await calls()).filter(([name]) => name === 'tag'), [tag, tag]);
  assert.deepEqual(names.filter((name) => name !== 'image'), ['build', 'tag', 'build', 'tag', 'build']);
});

test('dockerfile の相対パスは設定のディレクトリから数え、Dockerfile のあるディレクトリだけをビルドに渡す', async () => {
  const other = { ...project, key: 'OTHER' };
  const { base, projects } = await prepareImages({ directory, config: configWith({ ...project, dockerfile: 'site/Dockerfile' }, other) });

  assert.deepEqual((await builds()).at(-1), [
    'build', '--tag', 'backlog-agent-runner-project:PROJ',
    '--file', join(directory, 'site/Dockerfile'), join(directory, 'site'),
  ]);
  assert.equal(base, `id-of-${baseImage}`);
  assert.deepEqual([...projects], [
    ['PROJ', 'id-of-backlog-agent-runner-project:PROJ'], ['OTHER', `id-of-${baseImage}`],
  ]);
});

for (const [name, dockerfile] of [
  ['.env と同じディレクトリ', 'Dockerfile'],
  ['.env より上のディレクトリ', '../Dockerfile'],
  ['.env のディレクトリへのリンク', 'link/Dockerfile'],
] as const) {
  test(`${name}の Dockerfile は、何もビルドせずに断る`, async () => {
    await symlink(directory, join(directory, 'link'));
    const config = configWith({ ...project, key: 'FIRST', dockerfile: 'site/Dockerfile' }, { ...project, dockerfile });
    await assert.rejects(prepareImages({ directory, config }), (error: Error) =>
      error.message.includes('.env') && error.message.includes('PROJ'));
    assert.deepEqual(await calls(), []);
  });
}

test('.env がリンクなら、リンク先が入る場所の Dockerfile も断る', async () => {
  const secrets = join(root, 'secrets');
  await mkdir(join(secrets, 'keys'), { recursive: true });
  await writeFile(join(secrets, 'keys', 'env'), 'KEY=value\n');
  await removeTree(join(directory, '.env'));
  await symlink(join(secrets, 'keys', 'env'), join(directory, '.env'));
  await assert.rejects(prepareImages({ directory, config: withDockerfile(join(secrets, 'Dockerfile')) }), /\.env/);
  assert.deepEqual(await calls(), []);
});

test('.env がなければ、設定のディレクトリの Dockerfile も使える', async () => {
  await removeTree(join(directory, '.env'));
  const { projects } = await prepareImages({ directory, config: withDockerfile('Dockerfile') });
  assert.equal(projects.get('PROJ'), 'id-of-backlog-agent-runner-project:PROJ');
});

test('ビルドに失敗したら、どのイメージかを示して失敗する', async () => {
  await prepareImages({ directory, config: configWith(project) });
  await failBuilds(binDir);
  await assert.rejects(prepareImages({ directory, config: withDockerfile('site/Dockerfile') }),
    /backlog-agent-runner-project:PROJ のビルドに失敗しました/);
});

test('ビルドが30分たっても終わらなければ、止めて失敗する', { timeout: 20_000 }, async () => {
  await hangBuilds(binDir);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const failed = assert.rejects(prepareImages({ directory, config: configWith(project) }), /30分たっても終わらない/);
    while ((await builds()).length === 0);
    mock.timers.tick(30 * 60_000);
    await failed;
  } finally {
    mock.timers.reset();
  }
});
