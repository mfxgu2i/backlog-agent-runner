import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { docker } from '../../src/daemon/docker.ts';
import { baseImage, buildBaseImage, prepareImages } from '../../src/daemon/images.ts';
import { project } from '../support/fixtures.ts';

const layersOf = async (image: string) =>
  JSON.parse(await docker(['image', 'inspect', '--format', '{{json .RootFS.Layers}}', image])) as string[];

test('FROM backlog-agent-runner-base と書いた Dockerfile が、いまの版のベースイメージからできる', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'images-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => docker(['rmi', 'backlog-agent-runner-project:IMAGES_TEST']));
  await mkdir(join(directory, 'site'));
  await writeFile(join(directory, 'site', 'Dockerfile'), 'FROM backlog-agent-runner-base\nRUN echo ok > /tmp/added\n');
  await buildBaseImage();

  const { projects } = await prepareImages({
    directory,
    config: {
      backlog: { host: 'example.backlog.jp' }, dataDir: join(directory, 'data'), pollSeconds: 60,
      limits: { workMinutes: 60, verifyMinutes: 15, usd: 5, memoryGb: 6 },
      projects: [{ ...project, key: 'IMAGES_TEST', dockerfile: 'site/Dockerfile' }],
    },
  });

  const base = await layersOf(baseImage);
  const built = await layersOf(projects.get('IMAGES_TEST')!);
  assert.deepEqual(built.slice(0, base.length), base);
  assert.equal(built.length, base.length + 1);
});
