import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runOnce, setUp } from '../support/flow.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));

describe('npm のパッケージ', { timeout: 300_000 }, () => {
  let directory: string;
  let tarball: string;
  let installed: string;

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'package-test-'));
    await run('npm', ['pack', '--pack-destination', directory], { cwd: root });
    const [name] = (await readdir(directory)).filter((each) => each.endsWith('.tgz'));
    tarball = join(directory, name!);
    await run('npm', ['install', '--no-audit', '--no-fund', '--prefix', directory, tarball], { cwd: directory });
    installed = join(directory, 'node_modules', 'backlog-agent-runner');
  });

  after(() => rm(directory, { recursive: true, force: true }));

  test('決めたファイルだけが入っている', async () => {
    const { stdout } = await run('tar', ['-tzf', tarball]);
    const files = stdout.trim().split('\n').map((name) => name.replace(/^package\//, ''));
    const allowed = /^(dist\/|images\/|src\/container\/|src\/shared\/|(package\.json|npm-shrinkwrap\.json|\.dockerignore)$)/;
    assert.deepEqual(files.filter((name) => !allowed.test(name)), []);
    for (const name of [
      'dist/cli.js', 'images/base/Dockerfile', 'images/base/squid.conf', 'images/base/llm-relay.conf', 'images/base/run-proxy',
      'images/base/wait-for-proxy',
      'images/base/skills/yomiyasu/SKILL.md', 'images/base/skills/yomiyasu/LICENSE', 'images/examples/php/Dockerfile', 'npm-shrinkwrap.json', '.dockerignore',
    ]) assert.ok(files.includes(name), name);
  });

  test('導入したコマンドが動く', async () => {
    const command = join(directory, 'node_modules', '.bin', 'backlog-agent-runner');
    await assert.rejects(
      run(command, ['start'], { env: { PATH: process.env.PATH, HOME: directory } }),
      (error: any) => error.code === 1 && /設定ファイルが見つかりません/.test(error.stderr),
    );
  });

  test('導入したパッケージだけで、イメージのビルドから報告までが通る', async (t) => {
    const { buildBaseImage } = await import(join(installed, 'dist', 'daemon', 'images.js'));
    await buildBaseImage();
    const daemonScript = join(directory, 'daemon.mjs');
    await writeFile(daemonScript, `import { start } from ${JSON.stringify(join(installed, 'dist', 'daemon', 'main.js'))};
const [directory, backlogBaseUrl] = process.argv.slice(2);
await start({ directory, backlogBaseUrl, pollSeconds: 0.2, env: process.env });
`);
    const scenario = await setUp(t, { daemonScript });
    const reported = await runOnce(scenario, scenario.assignedIssue('submit'));
    assert.match(reported, /^PR を作成しました。/, await scenario.context());
  });
});
