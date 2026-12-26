import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../src/daemon/config.ts';
import { baseImage, prepareImages } from '../../src/daemon/images.ts';
import { removeTree } from '../../src/daemon/remove-tree.ts';
import { project } from '../support/fixtures.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const originalPath = process.env.PATH;

let root: string;
let binDir: string;
let directory: string;

const fakeDocker = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const built = (tag) => __dirname + '/' + encodeURIComponent(tag);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
if (args[0] === 'build') {
  if (fs.existsSync(__dirname + '/fail-build')) process.exit(1);
  fs.writeFileSync(built(args[args.indexOf('--tag') + 1]), '');
}
if (args[0] === 'image') {
  const name = args.at(-1);
  if (fs.existsSync(built(name))) console.log('id-of-' + name);
}
`;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'images-')));
  binDir = join(root, 'bin');
  directory = join(root, 'home', 'runner');
  await mkdir(binDir);
  await mkdir(join(directory, 'site'), { recursive: true });
  await writeFile(join(directory, '.env'), 'KEY=value\n');
  await writeFile(join(binDir, 'docker'), fakeDocker);
  await chmod(join(binDir, 'docker'), 0o755);
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await removeTree(root);
});

const configWith = (...projects: Config['projects']): Config => ({
  backlog: { host: 'example.backlog.jp' }, dataDir: join(root, 'data'), pollSeconds: 60,
  limits: { workMinutes: 60, verifyMinutes: 15, usd: 5 }, projects,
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
    'build', '--tag', baseImage,
    '--file', join(repositoryRoot, 'images/base/Dockerfile'), repositoryRoot,
  ]]);
  assert.deepEqual([...first], [['PROJ', `id-of-${baseImage}`]]);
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
  const images = await prepareImages({ directory, config: configWith({ ...project, dockerfile: 'site/Dockerfile' }, other) });

  assert.deepEqual((await builds()).at(-1), [
    'build', '--tag', 'backlog-agent-runner-project:PROJ',
    '--file', join(directory, 'site/Dockerfile'), join(directory, 'site'),
  ]);
  assert.deepEqual([...images], [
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
  const images = await prepareImages({ directory, config: withDockerfile('Dockerfile') });
  assert.equal(images.get('PROJ'), 'id-of-backlog-agent-runner-project:PROJ');
});

test('ビルドに失敗したら、どのイメージかを示して失敗する', async () => {
  await prepareImages({ directory, config: configWith(project) });
  await writeFile(join(binDir, 'fail-build'), '');
  await assert.rejects(prepareImages({ directory, config: withDockerfile('site/Dockerfile') }),
    /backlog-agent-runner-project:PROJ のビルドに失敗しました/);
});
