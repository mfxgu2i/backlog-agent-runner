import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test, type TestContext } from 'node:test';
import { inspect, promisify } from 'node:util';
import { ExplainedError } from '../../src/daemon/error-message.ts';
import { Git, RESULT_BRANCH } from '../../src/daemon/git.ts';
import { commitFile, git as run } from '../support/git.ts';

const git = new Git();
const LLM_KEY = 'sk-test-git-0123456789';
type Fixture = Awaited<ReturnType<typeof createFixture>>;

const execFileAsync = promisify(execFile);
let template: string;
let baseCommit: string;
let existingBranchCommit: string;

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'git-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(template, root, { recursive: true });
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const agentRepository = join(root, 'repo');
  const bareDirectory = join(root, 'bare.git');
  const bundle = join(root, 'commits.bundle');

  const createBundle = (...options: string[]) =>
    run(agentRepository, 'bundle', 'create', bundle, ...options, 'refs/heads/feature/PROJ-1');
  const importBundle = (targetBranch = 'main', importer = git, startCommit = baseCommit) =>
    importer.importCommits({
      url: remote, bareDirectory, bundle, branch: 'feature/PROJ-1',
      startCommit, baseBranch: 'main', targetBranch, llmApiKey: LLM_KEY,
    });

  return {
    root, remote, seed, agentRepository, bareDirectory, bundle, createBundle, importBundle,
    remoteCommit: (branch: string) => run(remote, 'rev-parse', `refs/heads/${branch}`),
    cloneForWork: (branch: string, targetBranch = 'main', baseBranch = 'main') =>
      git.cloneForWork({
        url: remote, directory: join(root, `work-${branch.replace('/', '-')}`), branch, baseBranch, targetBranch,
      }),
    async importCommits(...args: Parameters<typeof importBundle>) {
      await createBundle();
      return importBundle(...args);
    },
  };
}

async function pushFromAnotherClone({ root, remote }: Fixture, branch: string): Promise<string> {
  const directory = join(root, 'human');
  await run(root, 'clone', '-q', remote, directory);
  await run(directory, 'switch', '-q', '-c', branch);
  const commit = await commitFile(directory, 'human.txt');
  await run(directory, 'push', '-q', 'origin', branch);
  return commit;
}

async function replaceBranchWithUnrelatedHistory(directory: string, branch: string): Promise<void> {
  await run(directory, 'switch', '-q', '--orphan', 'unrelated');
  await commitFile(directory, 'unrelated.txt');
  await run(directory, 'branch', '-f', branch, 'unrelated');
}

before(async () => {
  template = await mkdtemp(join(tmpdir(), 'git-template-'));
  const remote = join(template, 'remote.git');
  const seed = join(template, 'seed');
  await run(template, 'init', '-q', '--bare', '-b', 'main', remote);
  await run(remote, 'config', 'receive.autoGC', 'false');
  await run(template, 'init', '-q', '-b', 'main', seed);
  baseCommit = await commitFile(seed, 'base.txt');
  await run(seed, 'push', '-q', remote, 'main');
  await run(seed, 'switch', '-q', '-c', 'feature/PROJ-2');
  existingBranchCommit = await commitFile(seed, 'existing.txt');
  await run(seed, 'push', '-q', remote, 'feature/PROJ-2');
  await git.cloneForWork({
    url: remote, directory: join(template, 'repo'), branch: 'feature/PROJ-1', baseBranch: 'main', targetBranch: 'main',
  });
});

after(async () => {
  await rm(template, { recursive: true, force: true });
});

describe('並べて動かすテスト', { concurrency: true }, () => {
  test('手元の Git の版を返す', async () => {
    assert.match(await git.version(), /^git version \d+\.\d+\.\d+/);
  });

  test('課題用ブランチがなければ基点から、あれば続きから始める', async (t) => {
    const { root, cloneForWork } = await createFixture(t);
    assert.equal((await cloneForWork('feature/PROJ-1')).startCommit, baseCommit);
    assert.equal((await cloneForWork('feature/PROJ-2')).startCommit, existingBranchCommit);
    assert.equal(await run(join(root, 'work-feature-PROJ-1'), 'branch', '--show-current'), 'feature/PROJ-1');
    assert.equal(await run(join(root, 'work-feature-PROJ-2'), 'branch', '--show-current'), 'feature/PROJ-2');
  });

  test('基点に取り込み済みの課題用ブランチがあれば、基点の最新から始め、強制せずに push できる', async (t) => {
    const { root, remote, seed, bareDirectory, remoteCommit, cloneForWork } = await createFixture(t);
    await run(seed, 'switch', '-q', 'main');
    await run(seed, 'merge', '-q', '--no-ff', '--no-edit', 'feature/PROJ-2');
    const latest = await commitFile(seed, 'later.txt');
    await run(seed, 'push', '-q', remote, 'main');

    const { startCommit } = await cloneForWork('feature/PROJ-2');
    assert.equal(startCommit, latest);

    const agentRepository = join(root, 'work-feature-PROJ-2');
    const commit = await commitFile(agentRepository, 'a.txt');
    const bundle = join(root, 'commits.bundle');
    await run(agentRepository, 'bundle', 'create', bundle, 'refs/heads/feature/PROJ-2');
    const imported = await git.importCommits({
      url: remote, bareDirectory, bundle, branch: 'feature/PROJ-2',
      startCommit, baseBranch: 'main', targetBranch: 'main', llmApiKey: LLM_KEY,
    });
    assert.deepEqual(imported, { commit, hasNewCommits: true });
    await git.push({ bareDirectory, branch: 'feature/PROJ-2' });
    assert.equal(await remoteCommit('feature/PROJ-2'), commit);
  });

  test('課題用ブランチが統合先にだけ入っていれば、続きから始める', async (t) => {
    const { remote, seed, cloneForWork } = await createFixture(t);
    await run(seed, 'push', '-q', remote, 'feature/PROJ-2:refs/heads/staging');
    assert.equal((await cloneForWork('feature/PROJ-2', 'staging')).startCommit, existingBranchCommit);
  });

  for (const [name, targetBranch, baseBranch] of [
    ['統合先', 'feature', 'main'], ['基点', 'main', 'feature'],
  ] as const) {
    test(`${name}のブランチがなければ、名前を付けて失敗する`, async (t) => {
      const { cloneForWork } = await createFixture(t);
      await assert.rejects(cloneForWork('feature/PROJ-1', targetBranch, baseBranch), (error) => {
        assert.ok(error instanceof ExplainedError);
        assert.equal(error.message, 'Backlog Git に feature ブランチがありません。\n私を管理しているユーザーに、baseBranch と targetBranch の設定を確かめるよう依頼してください。');
        return true;
      });
    });
  }

  test('サブモジュールは取得しない', async (t) => {
    const { root, remote, seed, cloneForWork } = await createFixture(t);
    await run(seed, 'update-index', '--add', '--cacheinfo', `160000,${baseCommit},module`);
    await writeFile(join(seed, '.gitmodules'), `[submodule "module"]\n\tpath = module\n\turl = ${remote}\n`);
    await run(seed, 'add', '.gitmodules');
    await run(seed, 'commit', '-q', '-m', 'module');
    await run(seed, 'push', '-q', remote, 'HEAD:refs/heads/feature/PROJ-1');
    await cloneForWork('feature/PROJ-1');
    assert.deepEqual(await readdir(join(root, 'work-feature-PROJ-1', 'module')), []);
  });

  test('新しいコミットを取り込んで push する', async (t) => {
    const { agentRepository, bareDirectory, remoteCommit, importCommits } = await createFixture(t);
    const commit = await commitFile(agentRepository, 'a.txt');
    assert.deepEqual(await importCommits(), { commit, hasNewCommits: true });
    await git.push({ bareDirectory, branch: 'feature/PROJ-1' });
    assert.equal(await remoteCommit('feature/PROJ-1'), commit);
  });

  test('課題用ブランチだけを取り込み、タグやほかのブランチは移さない', async (t) => {
    const { agentRepository, bareDirectory, importCommits } = await createFixture(t);
    await commitFile(agentRepository, 'a.txt');
    await run(agentRepository, 'tag', 'agent-tag');
    await run(agentRepository, 'branch', 'agent-branch');
    await importCommits();
    assert.equal(await run(bareDirectory, 'for-each-ref', 'refs/tags', 'refs/heads/agent-branch'), '');
  });

  test('Backlog Git に agent-result ブランチがあっても、エージェントの結果で置き換える', async (t) => {
    const { remote, seed, agentRepository, importCommits } = await createFixture(t);
    await run(seed, 'push', '-q', remote, `feature/PROJ-2:refs/heads/${RESULT_BRANCH}`);
    const commit = await commitFile(agentRepository, 'a.txt');
    assert.deepEqual(await importCommits(), { commit, hasNewCommits: true });
  });

  test('基点か統合先に入っているコミットだけなら、新しいコミットはない', async (t) => {
    const { agentRepository, bareDirectory, importCommits } = await createFixture(t);
    assert.equal((await importCommits()).hasNewCommits, false);
    await rm(bareDirectory, { recursive: true });
    await run(agentRepository, 'reset', '-q', '--hard', 'origin/feature/PROJ-2');
    assert.equal((await importCommits('feature/PROJ-2')).hasNewCommits, false);
  });

  test('作業を始めたコミットから続いていなければ失敗する', async (t) => {
    const { agentRepository, importCommits } = await createFixture(t);
    await replaceBranchWithUnrelatedHistory(agentRepository, 'feature/PROJ-1');
    await assert.rejects(importCommits(), /^Error: 既存のコミット履歴が変わってしまったため、変更を反映しませんでした。\n/);
  });

  for (const [name, replace] of [
    ['別のリポジトリを指すファイル', ({ bundle, seed }) => writeFile(bundle, `gitdir: ${join(seed, '.git')}\n`)],
    ['別のリポジトリへのリンク', ({ bundle, seed }) => symlink(join(seed, '.git'), bundle)],
    ['束でないファイル', ({ bundle }) => writeFile(bundle, Buffer.alloc(100_000, 0xff))],
    ['途中で切れた束', async (fixture) => {
      await fixture.createBundle();
      await writeFile(fixture.bundle, (await readFile(fixture.bundle)).subarray(0, -30));
    }],
    ['別のブランチの束', ({ bundle, seed }) => run(seed, 'bundle', 'create', bundle, 'refs/heads/main')],
  ] satisfies [string, (fixture: Fixture) => Promise<unknown>][]) {
    test(`${name}は取り込まない`, async (t) => {
      const fixture = await createFixture(t);
      await commitFile(fixture.agentRepository, 'a.txt');
      await replace(fixture);
      await assert.rejects(fixture.importBundle(), /git .*に失敗しました/);
      assert.equal(await run(fixture.bareDirectory, 'for-each-ref', `refs/heads/${RESULT_BRANCH}`), '');
    });
  }

  test('ファイルの中身が欠けた束は、API キーがないことにせずに断る', async (t) => {
    const { agentRepository, createBundle, importBundle } = await createFixture(t);
    await commitFile(agentRepository, 'a.txt', LLM_KEY);
    await createBundle('--filter=blob:none');
    await assert.rejects(importBundle(), /rev-list --objects .*に失敗しました: .*missing/);
  });

  for (const [name, commitKey] of [
    ['途中のコミットで消したファイル', async (repository: string) => {
      await commitFile(repository, 'removed.txt', `key=${LLM_KEY}\n`);
      await run(repository, 'rm', '-q', 'removed.txt');
      await run(repository, 'commit', '-q', '-m', 'remove');
    }],
    ['バイナリのファイル', (repository: string) =>
      commitFile(repository, 'image.bin', Buffer.concat([Buffer.from([0, 255, 128, 10]), Buffer.from(LLM_KEY), Buffer.alloc(9)]))],
    ['大きなファイル', (repository: string) =>
      commitFile(repository, 'large.txt', `${'x'.repeat(5_000_000)}${LLM_KEY}${'x'.repeat(1_000_000)}`)],
    ['コミットメッセージ', (repository: string) =>
      run(repository, 'commit', '-q', '--allow-empty', '-m', `使ったキーは ${LLM_KEY}`)],
    ['ファイルの名前', async (repository: string) => {
      await writeFile(join(repository, `${LLM_KEY}.txt`), 'x');
      await run(repository, 'add', '--all');
      await run(repository, 'commit', '-q', '-m', 'add');
    }],
  ] as const) {
    test(`${name}に LLM の API キーがあれば、値を出さずに失敗する`, async (t) => {
      const { agentRepository, importCommits } = await createFixture(t);
      await commitKey(agentRepository);
      await commitFile(agentRepository, 'a.txt');
      await assert.rejects(importCommits(), (error: Error) => {
        assert.match(error.message, /^コミットに LLM の API キーが含まれていたため、変更を反映しませんでした。\n/);
        assert.ok(!inspect(error, { depth: Infinity, showHidden: true }).includes(LLM_KEY));
        return true;
      });
    });
  }

  for (const existing of ['baseBranch', 'targetBranch', 'startCommit'] as const) {
    test(`LLM の API キーが ${existing} にもとからあれば、止めない`, async (t) => {
      const { remote, seed, agentRepository, bareDirectory, importCommits } = await createFixture(t);
      const branch = { baseBranch: 'main', targetBranch: 'staging', startCommit: 'feature/PROJ-1' }[existing];
      await run(seed, 'switch', '-q', '-C', 'key', baseCommit);
      const keyCommit = await commitFile(seed, 'key.txt', LLM_KEY);
      await run(seed, 'push', '-q', remote, `${baseCommit}:refs/heads/staging`);
      await run(seed, 'push', '-q', remote, `key:refs/heads/${branch}`);
      await run(agentRepository, 'fetch', '-q', remote, branch);
      await run(agentRepository, 'reset', '-q', '--hard', 'FETCH_HEAD');
      const importing = () => importCommits('staging', git, existing === 'startCommit' ? keyCommit : baseCommit);
      assert.deepEqual(await importing(), { commit: keyCommit, hasNewCommits: existing === 'startCommit' });

      await rm(bareDirectory, { recursive: true });
      const commit = await commitFile(agentRepository, 'a.txt');
      assert.deepEqual(await importing(), { commit, hasNewCommits: true });
    });
  }

  test('作業中に人が push していたら、上書きせずに失敗する', async (t) => {
    const fixture = await createFixture(t);
    const { agentRepository, bareDirectory, remoteCommit, importCommits } = fixture;
    await commitFile(agentRepository, 'a.txt');
    await importCommits();
    const humanCommit = await pushFromAnotherClone(fixture, 'feature/PROJ-1');
    await assert.rejects(git.push({ bareDirectory, branch: 'feature/PROJ-1' }), /git .*push .*に失敗しました/);
    assert.equal(await remoteCommit('feature/PROJ-1'), humanCommit);
  });
});

test('手元の環境変数を Git に引き継がない', async (t) => {
  const { root, cloneForWork } = await createFixture(t);
  process.env.GIT_DIR = join(root, 'nowhere');
  try {
    assert.equal((await cloneForWork('feature/PROJ-1')).startCommit, baseCommit);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test('常駐プロセスを動かすユーザーの Git の設定を読まない', async (t) => {
  const { root, remote, cloneForWork } = await createFixture(t);
  await writeFile(join(root, '.gitconfig'), `[url "/nonexistent/"]\n\tinsteadOf = ${remote}\n`);
  const home = process.env.HOME;
  process.env.HOME = root;
  try {
    assert.equal((await cloneForWork('feature/PROJ-1')).startCommit, baseCommit);
  } finally {
    process.env.HOME = home;
  }
});

test('SSH の接続に GIT_SSH_COMMAND と ssh-agent を使い、失敗した操作と標準エラーを例外に入れる', async (t) => {
  const { root } = await createFixture(t);
  const ssh = join(root, 'fake-ssh');
  await writeFile(ssh, '#!/bin/sh\necho "fake-ssh $1 $2 agent=$SSH_AUTH_SOCK" >&2\nexit 255\n', { mode: 0o755 });
  Object.assign(process.env, { GIT_SSH_COMMAND: `'${ssh}' -i ~/key`, SSH_AUTH_SOCK: '/nonexistent/agent' });
  try {
    await assert.rejects(
      git.cloneForWork({
        url: 'ssh://git@example.backlog.jp/PROJ/app.git', directory: join(root, 'ssh-work'),
        branch: 'feature/PROJ-1', baseBranch: 'main', targetBranch: 'main',
      }),
      ({ message }: Error) => {
        assert.match(message, /git .*clone .*に失敗しました/);
        assert.ok(message.includes(`fake-ssh -i ${process.env.HOME}/key agent=/nonexistent/agent`), message);
        return true;
      },
    );
  } finally {
    delete process.env.GIT_SSH_COMMAND;
    delete process.env.SSH_AUTH_SOCK;
  }
});

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
};

test('取り込みのあとに、裏で動き続ける maintenance を始めない', async (t) => {
  const fixture = await createFixture(t);
  await commitFile(fixture.agentRepository, 'new.txt');
  const trace = join(fixture.root, 'trace');

  await withFakeGit(fixture.root, `export GIT_TRACE='${trace}'`, () => fixture.importCommits());

  const traced = await readFile(trace, 'utf8');
  assert.match(traced, /git .*bundle unbundle /);
  assert.doesNotMatch(traced, /maintenance/);
});

test('時間切れになった Git は、子プロセスを残さない', async (t) => {
  const { root } = await createFixture(t);
  const bin = join(root, 'bin');
  const pidFile = join(root, 'ssh.pid');
  await mkdir(bin);
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 20 2>/dev/null\n`);
  await chmod(join(bin, 'ssh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  const impatient = new Git({ timeoutsMs: { transfer: 2000 } });
  try {
    await assert.rejects(
      impatient.cloneForWork({
        url: 'ssh://git@example.backlog.jp/PROJ/app.git', directory: join(root, 'ssh-work'),
        branch: 'feature/PROJ-1', baseBranch: 'main', targetBranch: 'main',
      }),
      /git .*clone .*が時間切れになりました/,
    );
  } finally {
    process.env.PATH = path;
  }
  const pid = Number(await readFile(pidFile, 'utf8'));
  t.after(() => {
    if (isRunning(pid)) process.kill(pid, 'SIGKILL');
  });
  for (let waited = 0; waited < 2000 && isRunning(pid); waited += 100) await sleep(100);
  assert.equal(isRunning(pid), false);
});

test('止めたあとは、新しい Git を始めない', async () => {
  const stopped = new Git();
  stopped.stop();
  await assert.rejects(stopped.version(), /Git を実行しませんでした/);
});

test('終わったばかりの Git を時間切れで止めても、例外で落ちない', async () => {
  const impatient = new Git({ timeoutsMs: { other: 200 } });
  const running = impatient.version();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  await assert.rejects(running, /git --version が時間切れになりました/);
});

test('開けるファイルの数を使い切っていても、落ちずに失敗を返す', async () => {
  const script = `import { openSync, writeSync } from 'node:fs';
    import { Git } from ${JSON.stringify(fileURLToPath(new URL('../../src/daemon/git.ts', import.meta.url)))};
    try {
      for (;;) openSync('/dev/null');
    } catch (error) {
      if (error.code !== 'EMFILE') throw error;
    }
    await new Git().version().catch((error) => writeSync(1, error.message));`;
  const { stdout } = await execFileAsync(
    'sh', ['-c', 'ulimit -n 64 && exec "$0" "$@"', process.execPath, '--input-type=module', '--eval', script]);
  assert.match(stdout, /^git --version に失敗しました: .*EMFILE/);
});

const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

async function withFakeGit<T>(root: string, script: string, action: () => Promise<T>): Promise<T> {
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\n${script}\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    return await action();
  } finally {
    process.env.PATH = path;
  }
}

for (const [name, script, expected] of [
  ['オブジェクトの一覧の取得が失敗した', `case "$*" in *' rev-list --objects '*) '${realGit}' "$@"; echo broken >&2; exit 1;; esac`, /rev-list --objects .*に失敗しました: broken/],
  ['オブジェクトの読み取りが失敗した', `case "$*" in *' cat-file '*) echo broken >&2; exit 1;; esac`, /cat-file .*に失敗しました: broken/],
  ['オブジェクトの読み取りが終わらない', `case "$*" in *' cat-file '*) exec sleep 20;; esac`, /cat-file .*が時間切れになりました/],
] as const) {
  test(`${name}とき、LLM の API キーがないことにせずに失敗する`, async (t) => {
    const { root, agentRepository, importCommits } = await createFixture(t);
    await commitFile(agentRepository, 'a.txt');
    const impatient = new Git({ timeoutsMs: { other: 3000 } });
    await assert.rejects(withFakeGit(root, script, () => importCommits('main', impatient)), expected);
  });
}

test('課題用ブランチが基点に取り込み済みかを調べられなければ、続きから始めずに失敗する', async (t) => {
  const { root, cloneForWork } = await createFixture(t);
  const script = `case "$*" in *' merge-base '*) echo broken >&2; exit 128;; esac`;
  await assert.rejects(
    withFakeGit(root, script, () => cloneForWork('feature/PROJ-2')), /merge-base .*に失敗しました: broken/);
});

test('LLM の API キーを、Git の引数にも環境変数にも渡さない', async (t) => {
  const { root, agentRepository, importCommits } = await createFixture(t);
  await commitFile(agentRepository, 'a.txt');
  const seen = join(root, 'seen');
  await withFakeGit(root, `{ echo "$@"; env; } >> '${seen}'`, () => importCommits());
  const text = await readFile(seen, 'utf8');
  assert.match(text, / cat-file /);
  assert.ok(!text.includes(LLM_KEY));
});

for (const [version, supported] of [
  ['git version 2.31.9', false], ['git version 1.99.0', false], ['git version 2.32.0', true],
  ['git version 2.39.5 (Apple Git-154)', true], ['git version 3.0.0', true],
] as const) {
  test(`${version} は、${supported ? '使える' : '必要な版を示して断る'}`, async (t) => {
    const { root } = await createFixture(t);
    await withFakeGit(root, `#!/bin/sh\necho '${version}'\n`, async () => {
      if (supported) await git.assertSupported();
      else await assert.rejects(git.assertSupported(), /2\.32/);
    });
  });
}

test('接続先のブランチと、既定のブランチを返す', async (t) => {
  const { root, remote, seed } = await createFixture(t);
  await run(seed, 'tag', 'v1');
  await run(seed, 'push', '-q', remote, 'main:release/1', 'v1');
  assert.deepEqual(await git.remoteBranches(remote), {
    branches: ['feature/PROJ-2', 'main', 'release/1'], defaultBranch: 'main',
  });

  const empty = join(root, 'empty.git');
  await run(root, 'init', '-q', '--bare', '-b', 'main', empty);
  assert.deepEqual(await git.remoteBranches(empty), { branches: [], defaultBranch: undefined });
});
