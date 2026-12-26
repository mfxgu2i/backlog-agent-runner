# npm で導入し、常駐させるまでの実装計画

> エージェントで実装するときは、superpowers:subagent-driven-development か superpowers:executing-plans のスキルを使い、タスクごとに進める。
> 進み具合は、各手順のチェックボックス（`- [ ]`）で管理する。

## 目標

`npm install -g`、`init`、`start`、`service install` の4つのコマンドで、常駐まで進められるようにする。

## 作り方

いまの `start` を、`~/.backlog-agent-runner/` の設定と `.env` を読み、イメージのビルドまで自分で行う形に変える。
その上に、対話で設定を作る `init` と、launchd か systemd に登録する `service` を足す。
パッケージには、常駐プロセスを JavaScript に変換したものと、イメージの材料を入れる。

## 使う技術

- TypeScript 7.1、Node.js 26、標準のテストランナー `node:test`
- 二重起動の検知に `node:sqlite`、対話に `node:readline/promises`、`.env` の読み取りに `node:util` の `parseEnv`
- 依存パッケージは、いまの `yaml` 2.9、`zod` 4.6、`@modelcontextprotocol/sdk` 1.32 から増やさない
- Docker、Git、launchd、systemd

## 設計書

[npm で導入し、常駐させるまでの設計](../specs/2026-12-26-npm-distribution-design.md)。
実装する人は、設計書とこの計画の両方を読む。

## 全体の制約

- Node.js は26以降、Git は2.32以降とする
- 対象の OS は macOS と Linux とし、`package.json` の `os` に `["darwin", "linux"]` と書く
- `package.json` の `private` は `true` のまま残す
- API キーを、ログ、画面、登録ファイル、イメージ、パッケージ、エラーの文面に出さない
- 環境変数の名前は `BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY` と `BACKLOG_AGENT_RUNNER_LLM_API_KEY` とし、コンテナに渡す名前は `LLM_API_KEY` のまま変えない
- 同じ名前の環境変数があっても、`.env` の値を使う
- どのコマンドも、root では動かさない
- 頼まれていない分岐や再試行を足さず、エラーを握りつぶさない
- コードのコメントは、ないと読む人が判断を誤ることだけに書く
- 実在の案件、プロジェクトキー、スペース名、URL、人名をリポジトリに書かない
- README は作らない
- コミットメッセージは `<type>: <subject>` の1行だけにする
- push は、そのつどユーザーの承認を取る

コマンドは Node.js 26 で動かす。
シェルの `node` が古いときは、`mise exec -- npm test` のように書く。

## 計画で決めたこと

設計書が実装に任せたことを、次のように決めた。

| 決めたこと | 内容と理由 |
|---|---|
| 二重起動の検知 | `daemon.lock` を SQLite で開き、排他のトランザクションを始めたままにする。強制終了しても OS がロックを外すので、次の起動の妨げにならない |
| 待ち始めたことの伝え方 | `data/ready.json` に、プロセス番号とアカウントの名前を書く。OS が示すプロセス番号と一致したときだけ、待ち始めたとみなす |
| 待ち始めるまでの時間 | 2分とする。10秒おきの起動し直しを何度か試せる |
| 作業中の課題のファイル | `data/current-issue` に、課題のキーだけを書く |
| 登録の名前 | launchd も systemd も `backlog-agent-runner` とする |
| 常駐のログ | `data/logs/service.log` に追記する |
| 止まるまで待つ時間 | 90秒とする。片付けにかかる最大の60秒より長い |
| ベースイメージの名前 | `backlog-agent-runner-base:<版>` とし、起動のたびに `latest` も付け直す |
| プロジェクトのイメージの名前 | `backlog-agent-runner-project:<プロジェクトキー>` とする |
| コンテナに使うイメージ | 名前ではなく ID で指定する。作業中に `service install` でビルドし直しても、作業と検証でイメージが変わらない |
| イメージの中のコード | TypeScript のまま入れる。リポジトリとパッケージで同じ `Dockerfile` を使え、テストしたものと配るものがそろう |
| 見本の置き場所 | `images/examples/` に、`chromium`、`php`、`node` を置く |
| 鍵を選んだときの `GIT_SSH_COMMAND` | `ssh -F /dev/null -i '<絶対パス>' -o IdentitiesOnly=yes` とする。`-F /dev/null` がないと、SSH の設定ファイルの鍵も使われる |

2026-12-26 に、手元で次のことを確かめた。

- Node.js 26 で、SQLite の排他のロックは別のプロセスからの2つ目を断り、`kill -9` のあとは外れる
- `launchctl bootout` は、プロセスが止まる前に戻る。止まり終わる前に `bootstrap` すると、終了コード5で失敗する
- 登録のない名前を `launchctl print` に渡すと、終了コード113になる
- launchd と systemd のどちらも、強制終了したプロセスを起動し直す
- `systemctl --user disable --now` は、プロセスが止まるまで戻らない
- systemd は、特権を付けた Debian のコンテナの中でも、ユーザーのサービスまで動く
- `readline` の入力は、途中で Ctrl+C か Ctrl+D を押すと `close` を出すだけで、質問の Promise は終わらない
- `npm-shrinkwrap.json` を入れたパッケージを導入しても、開発用の依存パッケージは入らない
- `docker image ls --quiet --no-trunc <名前>` は、イメージがなければ何も出さずに終了コード0で終わる
- PHP の見本と Node.js 22 の見本はビルドでき、権限を絞ったコンテナで動く

## 特に確かめること

設計書からは読み取れるが見落としやすく、使うユーザーが困りやすいもの。
それぞれのテストを、担当するタスクに入れてある。

1. 動いている常駐に `service install` を重ねても、止まり終わるのを待って登録し直せる（タスク9、タスク11）
2. 手で起動した `start` が残っているときの `service install` は、2分待たせずに、それを理由として示す（タスク11）
3. `init` の途中で Ctrl+C か Ctrl+D を押すと、何も書かずに終わる（タスク7、タスク8）
4. 鍵のファイルやディレクトリの名前に、空白、`#`、`&`、`%`、`'` があっても、`.env` と登録ファイルが正しく読まれる（タスク7、タスク9、タスク10）
5. 途中で止まった課題のプロジェクトを、次の起動までに設定から消していても、課題に報告される（タスク5）

## ファイルの構成

| ファイル | 役割 |
|---|---|
| `src/cli.ts` | コマンドの入口。Node.js の版を確かめてから、ほかを読み込む |
| `src/commands.ts` | 引数から、動かすコマンドを選ぶ |
| `src/node-version.ts` | 必要な Node.js の版と、足りないときの文面 |
| `src/package-root.ts` | パッケージの場所と版 |
| `src/daemon/settings.ts` | 設定ファイルと `.env` の読み取り |
| `src/daemon/docker.ts` | `docker` コマンドの実行。`container.ts` から分ける |
| `src/daemon/images.ts` | イメージのビルドと、`.env` が入る場所の拒否 |
| `src/daemon/lock.ts` | 二重起動の検知 |
| `src/daemon/state-files.ts` | `ready.json` と `current-issue` の読み書き |
| `src/daemon/interrupted.ts` | 途中で止まった課題の報告 |
| `src/init/env-file.ts` | `.env` の書き出し |
| `src/init/prompter.ts` | 端末での質問 |
| `src/init/init.ts` | `init` の流れ |
| `src/service/manager.ts` | launchd と systemd に共通の型 |
| `src/service/launchd.ts`、`src/service/systemd.ts` | OS ごとの登録 |
| `src/service/service.ts` | `service` の3つのコマンドの流れ |
| `images/examples/` | Dockerfile の見本 |

`src/daemon/main.ts` は、`start` の順序だけを持つ。
`start` を直接起動する部分は、`src/cli.ts` に移す。

## Task 1 設定と `.env` の読み取り

| 操作 | ファイル |
|---|---|
| 作る | `src/daemon/settings.ts` |
| 変える | `src/daemon/main.ts`、`test/support/daemon.ts` |
| テスト | `test/unit/settings.test.ts`、`test/unit/main.test.ts`、`test/docker/flow.test.ts` |

後のタスクに渡すもの

```ts
export const CONFIG_FILE = 'config.yaml';
export const ENV_FILE = '.env';
export type Settings = { directory: string; config: Config; backlogApiKey: string; llmApiKey: string };
export function assertNotRoot(): void;
export async function loadSettings(directory: string, env: NodeJS.ProcessEnv): Promise<Settings>;
// main.ts
export const log: (message: string) => void;
export async function start(options: {
  directory: string; env: NodeJS.ProcessEnv; backlogBaseUrl?: string;
}): Promise<never>;
```

`loadSettings` は、`.env` の値を渡された `env` に上書きする。
`GIT_SSH_COMMAND` や `DOCKER_HOST` も、Git と Docker に届くようにするためである。

- [ ] 手順1 失敗するテストを書く。`directory` は一時ディレクトリで、`config.example.yaml` を `config.yaml` として置く

```ts
const BACKLOG = 'BACKLOG_AGENT_RUNNER_BACKLOG_API_KEY';
const LLM = 'BACKLOG_AGENT_RUNNER_LLM_API_KEY';

test('.env の値を、同じ名前の環境変数より優先し、ほかの値も env に入れる', async () => {
  await writeFile(join(directory, '.env'), `${BACKLOG}=from-file\n${LLM}=llm\nGIT_SSH_COMMAND=ssh -i '/a b/key'\n`);
  const env = { [BACKLOG]: 'from-shell', HOME: '/home/user' };
  const settings = await loadSettings(directory, env);
  assert.equal(settings.backlogApiKey, 'from-file');
  assert.equal(settings.llmApiKey, 'llm');
  assert.equal(env.GIT_SSH_COMMAND, "ssh -i '/a b/key'");
  assert.equal(env.HOME, '/home/user');
});
test('.env がなければ、環境変数から読む', async () => {
  const settings = await loadSettings(directory, { [BACKLOG]: 'b', [LLM]: 'l' });
  assert.deepEqual([settings.backlogApiKey, settings.llmApiKey], ['b', 'l']);
});
test('.env で空にした値は、環境変数で補わずに失敗する', async () => {
  await writeFile(join(directory, '.env'), `${BACKLOG}=\n${LLM}=l\n`);
  await assert.rejects(loadSettings(directory, { [BACKLOG]: 'from-shell' }), new RegExp(BACKLOG));
});
test('.env を読めなければ、環境変数だけで進めずに失敗する', async () => {
  await mkdir(join(directory, '.env'));
  await assert.rejects(loadSettings(directory, { [BACKLOG]: 'b', [LLM]: 'l' }), /EISDIR/);
});
test('設定ファイルがなければ、場所と init を示して失敗する', async () => {
  await rm(join(directory, 'config.yaml'));
  await assert.rejects(loadSettings(directory, {}), /config\.yaml[\s\S]*backlog-agent-runner init/);
});
```

- [ ] 手順2 `node --test test/unit/settings.test.ts` が、`settings.ts` がないことで失敗するのを確かめる
- [ ] 手順3 `settings.ts` を実装する。`main.ts` の `requiredVariable` と root の確認を移す
- [ ] 手順4 `start` の引数を `directory` に変える。`main.ts` の末尾の `import.meta.main` の部分と、それを試す `main.test.ts` の末尾の2件は消す。同じことは、タスク6で `cli.ts` に対して確かめる
- [ ] 手順5 `test/support/daemon.ts` の1つ目の引数を `directory` に変え、`main.test.ts` と `flow.test.ts` の環境変数の名前を新しいものにそろえる。`flow.test.ts` で `BACKLOG_API_KEY` がコンテナにないことを見ている箇所は、新しい名前に変える
- [ ] 手順6 `npm test`、`npm run typecheck`、`npm run test:docker` を同時に流し、すべて通ることを確かめる
- [ ] 手順7 `feat: 設定とAPIキーを決まったディレクトリから読む` でコミットする

## Task 2 ベースイメージと見本

| 操作 | ファイル |
|---|---|
| 作る | `images/examples/chromium/Dockerfile`、`images/examples/php/Dockerfile`、`images/examples/node/Dockerfile` |
| 変える | `images/base/Dockerfile`、`images/base/mcp.json`、`.dockerignore`、`package.json` |
| 名前を変える | `package-lock.json` を `npm-shrinkwrap.json` にする |
| 消す | `images/node/Dockerfile` |
| テスト | `test/docker/image.test.ts` |

後のタスクに渡すもの

- `package.json` の `version` は `0.1.0`
- イメージの中の専用の Node.js は `/opt/agent/bin/node`

- [ ] 手順1 `image.test.ts` に失敗するテストを足す。見本のビルドは `buildTemporaryImage` を使い、`describe` の `concurrency` で同時に流す

```ts
test('プロジェクトが Node.js の版を変えても、run-agent と MCP のサーバーは専用の Node.js で動く', async (t) => {
  const built = await buildTemporaryImage(t, 'images/examples/node/Dockerfile', await nodeProject(t));
  assert.match(await dockerRun(['node', '--version'], [], built), /^v22\./);
  assert.match(await dockerRun(['cat', '/usr/local/bin/run-agent'], [], built), /exec \/opt\/agent\/bin\/node /);
  assert.deepEqual(await listToolsInContainer(built), ['ask', 'submit']);
});
test('Chromium の見本で、ページの画像を撮れる', async (t) => {
  const built = await buildTemporaryImage(t, 'images/examples/chromium/Dockerfile', join(root, 'images/examples/chromium'));
  const script = 'chromium --headless --no-sandbox --screenshot=/tmp/page.png "data:text/html,<h1>ok</h1>" && test -s /tmp/page.png';
  await dockerRun(['sh', '-c', script], [], built);
});
test('PHP の見本で、Composer が動く', async (t) => {
  const built = await buildTemporaryImage(t, 'images/examples/php/Dockerfile', join(root, 'images/examples/php'));
  const script = 'mkdir /tmp/project && cd /tmp/project && echo "{}" > composer.json && composer install && php --version';
  assert.match(await dockerRun(['sh', '-c', script], [], built), /PHP 8\./);
});
```

`nodeProject(t)` は、いまの「npm ci が HOME に残したファイルを」のテストから、`package.json` と `package-lock.json` を置く部分を取り出したものにする。
`listToolsInContainer` には、イメージの名前の引数を足す。

- [ ] 手順2 `node --test test/docker/image.test.ts` で、足した3件が失敗するのを確かめる
- [ ] 手順3 `package-lock.json` を `git mv` で `npm-shrinkwrap.json` に変え、`package.json` に `"version": "0.1.0"` を足して `npm install` を実行する。`.dockerignore`、`images/base/Dockerfile`、`image.test.ts` にある名前もそろえる
- [ ] 手順4 ベースイメージに専用の Node.js を置く。`run-agent` と `mcp.json` の `command` は、`/opt/agent/bin/node` を絶対パスで呼ぶ

```dockerfile
RUN mkdir -p /opt/agent/bin && cp /usr/local/bin/node /opt/agent/bin/node
```

- [ ] 手順5 見本を書く。Chromium は設計書の例のとおりとし、PHP は `composer php-cli php-curl php-mbstring php-xml php-zip unzip` を入れる。Node.js の見本は次のとおりにする

```dockerfile
# package.json と package-lock.json を、この Dockerfile と同じディレクトリに置く
FROM node:22-trixie-slim AS node

FROM backlog-agent-runner-base
RUN rm -rf /usr/local/lib/node_modules/npm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm

ENV npm_config_cache=/opt/npm-cache
COPY package.json package-lock.json /tmp/project/
RUN cd /tmp/project \
  && npm ci \
  && rm -rf /tmp/project \
  && chmod -R a+rwX /opt/npm-cache /home/agent
```

- [ ] 手順6 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順7 `feat: エージェント用のNode.jsを分け、Dockerfileの見本を追加する` でコミットする

## Task 3 イメージのビルド

| 操作 | ファイル |
|---|---|
| 作る | `src/package-root.ts`、`src/daemon/docker.ts`、`src/daemon/images.ts` |
| 変える | `src/daemon/container.ts`、`src/daemon/config.ts`、`src/daemon/steps.ts`、`src/daemon/main.ts`、`config.example.yaml`、`test/support/fixtures.ts` |
| テスト | `test/unit/images.test.ts`、`test/unit/config.test.ts`、`test/unit/steps.test.ts`、`test/docker/images.test.ts`、`test/docker/flow.test.ts` |

前のタスクから使うもの

- `Settings`、`ENV_FILE`

後のタスクに渡すもの

```ts
// package-root.ts
export const packageRoot: string;
export const packageVersion: string;
// docker.ts
export function dockerEnvironment(): NodeJS.ProcessEnv;
export async function docker(args: string[], env?: Record<string, string>): Promise<string>;
export async function dockerBuild(args: string[]): Promise<void>;
export function killRunningCommands(): void;
// images.ts
export const baseImage: string; // `backlog-agent-runner-base:${packageVersion}`
export async function buildBaseImage(): Promise<void>;
export async function prepareBaseImage(): Promise<string>; // なければビルドし、ID を返す
export async function prepareImages(settings: Pick<Settings, 'directory' | 'config'>): Promise<Map<string, string>>;
```

`prepareImages` は、プロジェクトのキーからイメージの ID を引ける `Map` を返す。
`ProjectConfig` は `image` をなくし、`dockerfile?: string` を加える。
`createSteps` は `images: Map<string, string>` を受け取り、コンテナのイメージに使う。

- [ ] 手順1 `test/unit/images.test.ts` に失敗するテストを書く。`PATH` に偽の `docker` を置き、受けた引数を記録する。偽の `docker` は、`image ls` に対して、用意した ID か空の行を返す

```ts
test('ベースイメージは、いまの版がなければ1回だけビルドし、latest を付け直す', async () => {
  const images = await prepareImages({ directory, config });
  assert.deepEqual(subcommands(), ['image ls', 'build', 'image ls', 'tag']);
  assert.equal(images.get('PROJ'), 'sha256:base');
});
test('いまの版があれば、ベースイメージをビルドしない', async () => {
  await prepareImages({ directory, config });
  assert.ok(!subcommands().includes('build'));
});
test('dockerfile の相対パスは設定のディレクトリから数え、そのディレクトリだけをビルドに渡す', async () => {
  const images = await prepareImages({ directory, config: withDockerfile('site/Dockerfile') });
  assert.deepEqual(lastCall('build'), [
    'build', '--tag', 'backlog-agent-runner-project:PROJ',
    '--file', join(directory, 'site/Dockerfile'), join(directory, 'site'),
  ]);
  assert.equal(images.get('PROJ'), 'sha256:project');
});
for (const [name, path] of [
  ['.env と同じディレクトリ', 'Dockerfile'], ['.env より上のディレクトリ', '../Dockerfile'],
  ['.env のディレクトリへのリンク', 'link/Dockerfile'],
]) {
  test(`${name}の Dockerfile は、何もビルドせずに断る`, async () => {
    await assert.rejects(prepareImages({ directory, config: withDockerfile(path) }), /\.env/);
    assert.deepEqual(subcommands(), []);
  });
}
test('.env がリンクなら、リンク先が入る場所の Dockerfile も断る', async () => {
  await assert.rejects(prepareImages({ directory, config: withDockerfile('secrets/Dockerfile') }), /\.env/);
});
test('ビルドに失敗したら、プロジェクトのキーを示して失敗する', async () => {
  await assert.rejects(prepareImages({ directory, config: withDockerfile('site/Dockerfile') }), /PROJ/);
});
```

`config.test.ts` には、`image` を書くと知らない項目として失敗することと、`dockerfile` を省けることのテストを足す。

- [ ] 手順2 `node --test test/unit/images.test.ts test/unit/config.test.ts` が失敗するのを確かめる
- [ ] 手順3 `container.ts` から `docker.ts` を分ける。`dockerBuild` は、時間の上限を付けず、出力をすべて標準エラーに流し、実行中のコマンドとして `killRunningCommands` で止められるようにする
- [ ] 手順4 `images.ts` を実装する。場所の確認は、`.env` の実際の場所が、Dockerfile のあるディレクトリの実際の場所の中にあるかで判断し、すべてのプロジェクトを確かめてからビルドを始める
- [ ] 手順5 `config.ts`、`steps.ts`、`main.ts` をつなぐ。`main.ts` では、いったん `createSteps` の直前で `prepareImages` を呼ぶ。`config.example.yaml` は `image` を `dockerfile: proj/Dockerfile` に変え、`dataDir` を `/home/user/.backlog-agent-runner/data` にする
- [ ] 手順6 `test/docker/images.test.ts` に、本物の Docker を使うテストを書く

```ts
test('FROM backlog-agent-runner-base と書いた Dockerfile が、いまの版のベースイメージからできる', async () => {
  const images = await prepareImages({ directory, config: withDockerfile('site/Dockerfile') });
  const layers = async (image: string) =>
    JSON.parse(await docker(['image', 'inspect', '--format', '{{json .RootFS.Layers}}', image])) as string[];
  const base = await layers(baseImage);
  assert.deepEqual((await layers(images.get('PROJ')!)).slice(0, base.length), base);
});
```

- [ ] 手順7 `flow.test.ts` の設定を、`image` から `dockerfile: <リポジトリ>/test/docker/fake-agent/Dockerfile` に変える。`before` では `buildBaseImage()` を呼び、変えたコードが必ずイメージに入るようにする
- [ ] 手順8 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順9 `feat: 起動するときにイメージをビルドする` でコミットする

## Task 4 起動の順序と二重起動の検知

| 操作 | ファイル |
|---|---|
| 作る | `src/daemon/lock.ts`、`src/daemon/state-files.ts` |
| 変える | `src/daemon/git.ts`、`src/daemon/main.ts` |
| テスト | `test/unit/lock.test.ts`、`test/unit/state-files.test.ts`、`test/unit/git.test.ts`、`test/unit/main.test.ts` |

前のタスクから使うもの

- `prepareImages`、`loadSettings`

後のタスクに渡すもの

```ts
// lock.ts
export function acquireLock(directory: string): { release(): void } | undefined; // 使用中なら undefined
// state-files.ts
export type Ready = { pid: number; account: string };
export async function writeReady(dataDir: string, account: string): Promise<void>; // pid は process.pid
export async function readReady(dataDir: string): Promise<Ready | undefined>;
export async function clearReady(dataDir: string): Promise<void>;
export const currentIssueFile: (dataDir: string) => string;
export async function writeCurrentIssue(dataDir: string, issueKey: string): Promise<void>;
export async function readCurrentIssue(dataDir: string): Promise<string | undefined>;
export async function clearCurrentIssue(dataDir: string): Promise<void>;
// Git に足すメソッド
assertSupported(): Promise<void>;
remoteBranches(url: string): Promise<{ branches: string[]; defaultBranch: string | undefined }>;
```

- [ ] 手順1 失敗するテストを書く

```ts
// lock.test.ts。holder は、ロックを取ったまま動き続ける子プロセス
test('別のプロセスが持っているあいだは取れず、強制終了されたら取れる', async () => {
  const holder = await startHolder(directory);
  assert.equal(acquireLock(directory), undefined);
  holder.kill('SIGKILL');
  await once(holder, 'close');
  const lock = acquireLock(directory);
  assert.ok(lock);
  lock.release();
});
test('使用中のほかの理由で開けなければ、失敗する', () => {
  assert.throws(() => acquireLock(join(directory, 'none')), /unable to open/);
});

// git.test.ts
for (const [version, supported] of [
  ['git version 2.31.9', false], ['git version 2.32.0', true],
  ['git version 2.39.5 (Apple Git-154)', true], ['git version 3.0.0', true],
] as const) {
  test(`${version} は、${supported ? '使える' : '必要な版を示して断る'}`, async () => {
    await withFakeGit(version, (git) => supported
      ? git.assertSupported()
      : assert.rejects(git.assertSupported(), /2\.32/));
  });
}
test('接続先のブランチと既定のブランチを返す', async () => {
  assert.deepEqual(await git.remoteBranches(remote), { branches: ['main', 'release/1'], defaultBranch: 'main' });
});
test('ブランチのないリポジトリでは、空の一覧を返す', async () => {
  assert.deepEqual(await git.remoteBranches(empty), { branches: [], defaultBranch: undefined });
});
```

`state-files.test.ts` では、書いたものを読めること、ないときは `undefined` になること、消したあとにもう一度消しても失敗しないことを確かめる。

- [ ] 手順2 `main.test.ts` に失敗するテストを書く。`beforeEach` で、`main` ブランチのあるリポジトリを `backlog.sshUrl` に置く

```ts
test('もう1つ動いていれば、コンテナを片付ける前に起動をやめる', async () => {
  const { stop } = await startWorkingDaemon();
  try {
    const before = (await dockerCalls()).length;
    await assert.rejects(run(), /すでに動いています/);
    assert.deepEqual(await callsAfter(before), [['version']]);
  } finally { await stop(); }
});
test('設定したブランチがなければ、残ったコンテナを片付けてから、ビルドせずに起動をやめる', async () => {
  await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('targetBranch: main', 'targetBranch: none'));
  await assert.rejects(run(), /website に none ブランチがありません/);
  assert.deepEqual(await dockerSubcommands(), ['version', 'ps', 'rm']);
});
test('待ち始めたら、アカウントの名前を示し、ready.json に書く', async () => {
  const { daemon, output, closed } = spawnDaemon();
  await until(() => exists(join(dataDir, 'ready.json')));
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'ready.json'), 'utf8')), { pid: daemon.pid, account: AI.name });
  daemon.kill('SIGTERM');
  await closed;
  assert.match(await output, new RegExp(`依頼を待ちます（アカウント: ${AI.name}、プロジェクト: PROJ）`));
});
test('前回の ready.json は、待ち始める前に消える', async () => {
  await writeFile(join(dataDir, 'ready.json'), '{"pid":1,"account":"old"}');
  backlog.failNext(401);
  await assert.rejects(run(), /401/);
  assert.ok(!(await exists(join(dataDir, 'ready.json'))));
});
```

- [ ] 手順3 `node --test test/unit/lock.test.ts test/unit/state-files.test.ts test/unit/git.test.ts test/unit/main.test.ts` が失敗するのを確かめる
- [ ] 手順4 `lock.ts` を実装する

```ts
const SQLITE_BUSY = 5;
// 参照がなくなると、ガベージコレクションが接続を閉じ、ロックも外れる
const held = new Set<DatabaseSync>();

export function acquireLock(directory: string): { release(): void } | undefined {
  const database = new DatabaseSync(join(directory, 'daemon.lock'), { timeout: 0 });
  try {
    database.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
  held.add(database);
  return {
    release() {
      held.delete(database);
      database.close();
    },
  };
}
```

- [ ] 手順5 `state-files.ts` を実装する。書き込みは、一時ファイルに書いてから名前を変える
- [ ] 手順6 `Git` に2つのメソッドを足す。`remoteBranches` は `git ls-remote --symref -- <url> HEAD 'refs/heads/*'` の結果から読み取る
- [ ] 手順7 `start` を設計書の順に並べ替える。`exitOnSignal` は AI アカウントが分かった直後、片付けの前に登録し、準備中に合図を受けても0で終わるようにする。設計書の6にあたる、途中で止まった作業の報告は、タスク5で足す
- [ ] 手順8 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順9 `feat: 二重の起動と設定の誤りを、依頼を待つ前に見つける` でコミットする

## Task 5 途中で止まった課題の報告

| 操作 | ファイル |
|---|---|
| 作る | `src/daemon/interrupted.ts` |
| 変える | `src/daemon/requester.ts`、`src/daemon/loop.ts`、`src/daemon/messages.ts`、`src/daemon/main.ts` |
| テスト | `test/unit/interrupted.test.ts`、`test/unit/main.test.ts`、`test/docker/flow.test.ts` |

前のタスクから使うもの

- `writeCurrentIssue`、`readCurrentIssue`、`clearCurrentIssue`、`currentIssueFile`

後のタスクに渡すもの

```ts
// requester.ts
export async function findRequester(client: BacklogClient, issue: Issue, ai: User):
  Promise<{ comments: Comment[]; requester: User | undefined }>;
// interrupted.ts
export async function reportInterrupted(options: {
  client: BacklogClient; ai: User; dataDir: string; log(message: string): void;
}): Promise<void>;
// messages.ts
export const INTERRUPTED_COMMENT: string;
export const INTERRUPTED_WITHOUT_REQUESTER_COMMENT: string;
```

`findRequester` は、`findNext` から、コメントとメンバーを取得して依頼者を決める部分を取り出したものにする。
メンバーは `issue.projectId` で取得する。
課題のプロジェクトが設定から消えていても、依頼者を決められるようにするためである。

文面は次のとおりにする。

```ts
export const INTERRUPTED_COMMENT = [
  '作業か報告の途中で常駐プロセスが止まったので、この依頼を最後まで進められませんでした。',
  'PR ができているか、更新されていることがあります。',
  'もう一度頼むときは、担当者を AI アカウントに戻してください。',
].join('\n');
export const INTERRUPTED_WITHOUT_REQUESTER_COMMENT =
  `${INTERRUPTED_COMMENT}\n\n担当者を戻す相手が分からないので、担当者を外しました。`;
```

- [ ] 手順1 `interrupted.test.ts` に失敗するテストを書く。`FakeBacklog` を使い、`report()` は `reportInterrupted` を呼ぶ

```ts
test('担当者が AI アカウントのままなら、報告して依頼者に戻し、ファイルを消す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester })];
  await writeCurrentIssue(dataDir, 'PROJ-1');
  await report();
  assert.deepEqual(backlog.updates.map(({ comment, assigneeId }) => ({ comment, assigneeId })),
    [{ comment: INTERRUPTED_COMMENT, assigneeId: String(requester.id) }]);
  assert.equal(await readCurrentIssue(dataDir), undefined);
});
test('依頼者が分からなければ、担当者を外して報告する', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: AI })];
  await writeCurrentIssue(dataDir, 'PROJ-1');
  await report();
  assert.equal(backlog.updates[0]?.comment, INTERRUPTED_WITHOUT_REQUESTER_COMMENT);
  assert.equal(backlog.updates[0]?.assigneeId, '');
});
for (const [name, overrides] of [
  ['担当者が変わっていれば', { assignee: requester }], ['完了していれば', { status: { id: 4 } }],
] as const) {
  test(`${name}、何も書かずにファイルを消す`, async () => {
    backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester, ...overrides })];
    await writeCurrentIssue(dataDir, 'PROJ-1');
    await report();
    assert.deepEqual(backlog.updates, []);
    assert.equal(await readCurrentIssue(dataDir), undefined);
  });
}
test('報告に失敗したら、理由とファイルの場所を示し、ファイルを残す', async () => {
  backlog.issues = [issue({ issueKey: 'PROJ-1', createdUser: requester })];
  await writeCurrentIssue(dataDir, 'PROJ-1');
  backlog.failNext(500, undefined, { method: 'PATCH', path: /PROJ-1$/ });
  await assert.rejects(report(), (error: Error) =>
    error.message.includes('500') && error.message.includes(currentIssueFile(dataDir)));
  assert.equal(await readCurrentIssue(dataDir), 'PROJ-1');
});
test('ファイルがなければ、Backlog に何も問い合わせない', async () => {
  await report();
  assert.deepEqual(backlog.requests, []);
});
```

- [ ] 手順2 `main.test.ts` に、次の失敗するテストを足す
  - 設定にないプロジェクトの課題のキーがファイルに残っていても、報告してから待ち始める
  - ブランチの設定に誤りがあっても、残ったコンテナを消し、途中で止まったことを報告してから起動をやめる
- [ ] 手順3 `flow.test.ts` に、失敗するテストを足す。`setUp` の戻り値には、`SIGKILL` で止めて終わりを待つ `crash()` を足す

```ts
for (const [name, stop] of [
  ['強制終了した', (scenario: Scenario) => scenario.crash()],
  ['合図で止めた', async (scenario: Scenario) => { scenario.stopDaemon(); await scenario.exit(); }],
] as const) {
  test(`作業中に${name}あとに起動すると、作業せずに報告し、担当者が依頼者に戻る`, async (t) => {
    const scenario = await setUp(t);
    const target = scenario.assignedIssue('endless');
    scenario.startDaemon();
    await scenario.until('作業が始まる', async () => (await scenario.logs()).includes('終わらない作業を始めます'));
    await stop(scenario);
    scenario.startDaemon();
    await scenario.until('報告する', () => scenario.backlog.updates.length > 0);
    await scenario.until('待ち始める', () => scenario.output().split('依頼を待ちます').length > 2);
    assert.equal(scenario.backlog.updates[0]!.comment, INTERRUPTED_COMMENT);
    assert.equal(target.assignee?.id, requester.id);
    assert.equal((await scenario.logNames()).length, 1);
    await scenario.assertNothingLeft();
  });
}
```

いまの「報告が500で失敗すると」のテストは、止まったあとにもう一度起動し、`INTERRUPTED_COMMENT` が付くことと、次に担当にした課題が処理されることまで確かめるように延ばす。

- [ ] 手順4 足したテストが失敗するのを確かめる
- [ ] 手順5 `findRequester` を取り出し、`reportInterrupted` を実装する
- [ ] 手順6 `main.ts` につなぐ。`work` の中で、`processIssue` の前に `writeCurrentIssue` を呼び、`steps.report` が終わった直後に `clearCurrentIssue` を呼ぶ。後片付けの失敗で止まったときに、報告済みの課題を途中で止まったと扱わないためである。合図を受けたときは何もしない
- [ ] 手順7 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順8 `feat: 途中で止まった課題をやり直さずに報告する` でコミットする

## Task 6 コマンドの入口と npm のパッケージ

| 操作 | ファイル |
|---|---|
| 作る | `src/cli.ts`、`src/commands.ts`、`src/node-version.ts`、`tsconfig.build.json`、`test/support/flow.ts` |
| 変える | `package.json`、`npm-shrinkwrap.json`、`.gitignore`、`test/docker/flow.test.ts` |
| テスト | `test/unit/cli.test.ts`、`test/docker/package.test.ts` |

後のタスクに渡すもの

```ts
// commands.ts
export async function runCommand(args: string[]): Promise<void>;
// node-version.ts
export const REQUIRED_NODE_MAJOR = 26;
export function nodeVersionProblem(version: string): string | undefined;
```

- [ ] 手順1 `cli.test.ts` に失敗するテストを書く。`runCli(args, home)` は、`HOME` を一時ディレクトリにして `src/cli.ts` を子プロセスで動かす

```ts
test('引数がないか知らないコマンドなら、使い方を示して終了コード1で終わる', async () => {
  for (const args of [[], ['serve'], ['service'], ['start', 'extra']]) {
    const { code, stderr } = await runCli(args, home);
    assert.equal(code, 1);
    assert.match(stderr, /使い方[\s\S]*init[\s\S]*start[\s\S]*service install/);
  }
});
test('start は、ホームの下の設定を読み、理由を時刻付きで標準エラーに出す', async () => {
  const { code, stderr } = await runCli(['start'], home);
  assert.equal(code, 1);
  assert.match(stderr, /^\d{4}-\d\d-\d\dT/);
  assert.ok(stderr.includes(join(home, '.backlog-agent-runner', 'config.yaml')));
});
test('Node.js の版が足りなければ、必要な版を示す', () => {
  assert.match(nodeVersionProblem('24.9.0')!, /26/);
  assert.equal(nodeVersionProblem('26.0.0'), undefined);
  assert.equal(nodeVersionProblem('27.1.0'), undefined);
});
test('必要な Node.js の版が、package.json とそろっている', () => {
  assert.equal(packageJson.engines.node, `>=${REQUIRED_NODE_MAJOR}`);
});
```

- [ ] 手順2 `node --test test/unit/cli.test.ts` が失敗するのを確かめる
- [ ] 手順3 `cli.ts` を書く。古い Node.js でも版の確認まで届くように、ほかのファイルはあとから読み込む

```ts
#!/usr/bin/env node
import { nodeVersionProblem } from './node-version.ts';

const problem = nodeVersionProblem(process.versions.node);
if (problem) {
  console.error(problem);
  process.exit(1);
}
const { runCommand } = await import('./commands.ts');
try {
  await runCommand(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
```

- [ ] 手順4 `commands.ts` を書く。このタスクでは `start` だけをつなぎ、使い方には4つのコマンドと `service status`、`service uninstall` を書く。`start` のエラーは `log` で時刻を付けて出し、終了コード1で終わる
- [ ] 手順5 `test/docker/flow.test.ts` の `setUp` と、それが使う関数を `test/support/flow.ts` に移す。常駐プロセスを起動するスクリプトを `daemonScript` で差し替えられるようにする
- [ ] 手順6 `package.test.ts` に失敗するテストを書く。`before` で、`npm pack --pack-destination` と、一時ディレクトリへの `npm install --prefix` を行う

```ts
test('決めたファイルだけが入っている', async () => {
  const { stdout } = await run('tar', ['-tzf', tarball]);
  const files = stdout.trim().split('\n').map((name) => name.replace(/^package\//, ''));
  const allowed = /^(dist\/|images\/|src\/container\/|src\/shared\/|(package\.json|npm-shrinkwrap\.json|\.dockerignore)$)/;
  assert.deepEqual(files.filter((name) => !allowed.test(name)), []);
  for (const name of ['dist/cli.js', 'images/base/Dockerfile', 'images/examples/php/Dockerfile', 'npm-shrinkwrap.json', '.dockerignore']) {
    assert.ok(files.includes(name), name);
  }
});
test('導入したコマンドが動く', async () => {
  await assert.rejects(run(join(prefix, 'node_modules/.bin/backlog-agent-runner'), ['start'], { env: { PATH, HOME: home } }),
    (error: any) => error.code === 1 && /設定ファイルがありません/.test(error.stderr));
});
test('導入したパッケージだけで、イメージのビルドから報告までが通る', async (t) => {
  const { buildBaseImage } = await import(join(installed, 'dist/daemon/images.js'));
  await buildBaseImage();
  const scenario = await setUp(t, { daemonScript: installedDaemonScript });
  const target = scenario.assignedIssue('submit');
  assert.match(await runOnce(scenario, target), /^PR を作りました。/);
});
```

`installedDaemonScript` は、導入先の `dist/daemon/main.js` の `start` を呼ぶ `.mjs` を、一時ディレクトリに書いたものにする。

- [ ] 手順7 `package.json` を仕上げる

```json
{
  "bin": { "backlog-agent-runner": "dist/cli.js" },
  "os": ["darwin", "linux"],
  "files": ["dist", "images", "src/container", "src/shared", "npm-shrinkwrap.json", ".dockerignore"],
  "scripts": {
    "build": "rm -rf dist && tsc -p tsconfig.build.json",
    "prepack": "npm run build"
  }
}
```

`tsconfig.build.json` は `tsconfig.json` を継ぎ、`noEmit` を `false`、`outDir` を `dist`、`rootDir` を `src`、`rewriteRelativeImportExtensions` を `true` とし、`src` から `src/container` を除いたものを対象にする。
`.gitignore` には `dist/` と `*.tgz` を足す。

- [ ] 手順8 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順9 `feat: npmのパッケージとコマンドを追加する` でコミットする

## Task 7 端末での質問と `.env` の書き出し

| 操作 | ファイル |
|---|---|
| 作る | `src/init/prompter.ts`、`src/init/env-file.ts` |
| テスト | `test/unit/prompter.test.ts`、`test/unit/env-file.test.ts` |

後のタスクに渡すもの

```ts
// prompter.ts
export type Prompter = {
  ask(question: string, defaultAnswer?: string): Promise<string>;
  secret(question: string): Promise<string>;
  choose(question: string, options: string[]): Promise<number>; // 選んだ項目の添字
  say(message: string): void;
};
export class PromptClosedError extends Error {}
export function terminalPrompter(input: Readable, output: Writable): Prompter;
// env-file.ts
export function formatEnv(values: Record<string, string>): string;
export const shellQuote: (text: string) => string;
```

- [ ] 手順1 失敗するテストを書く。`prompter.test.ts` では、`PassThrough` を入力と出力に使う

```ts
test('API キーは、入力しても出力に現れない', async () => {
  const answer = prompter.secret('API キー');
  input.write('sk-secret\r');
  assert.equal(await answer, 'sk-secret');
  assert.ok(!shown().includes('sk-secret'));
  assert.ok(shown().includes('API キー'));
});
test('何も入れなければ、標準の答えを使う', async () => {
  const answer = prompter.ask('ブランチ', 'main');
  input.write('\r');
  assert.equal(await answer, 'main');
});
test('標準の答えがなく、空白だけなら、もう一度質問する', async () => {
  const answer = prompter.ask('プロジェクト');
  input.write('  \r');
  await until(() => shown().split('プロジェクト').length > 2);
  input.write(' SITE \r');
  assert.equal(await answer, 'SITE');
});
test('一覧にない番号なら、もう一度質問する', async () => {
  const answer = prompter.choose('リポジトリ', ['website', 'shop']);
  input.write('3\r');
  await until(() => shown().split('リポジトリ').length > 2);
  input.write('2\r');
  assert.equal(await answer, 1);
});
for (const [name, key] of [['Ctrl+C', '\x03'], ['Ctrl+D', '\x04']] as const) {
  test(`${name} を押すと、PromptClosedError で終わる`, async () => {
    const answer = prompter.secret('API キー');
    input.write(key);
    await assert.rejects(answer, PromptClosedError);
  });
}

// env-file.test.ts
test('空白や記号のある値も、parseEnv で同じ値に戻る', () => {
  const values = {
    A: 'sk-a#b=c', B: `ssh -F /dev/null -i ${shellQuote("/a b/it's #1 & 50%")} -o IdentitiesOnly=yes`, C: 'a\\nb',
  };
  assert.deepEqual({ ...parseEnv(formatEnv(values)) }, values);
});
test('.env に書けない値なら、名前だけを示して失敗する', () => {
  assert.throws(() => formatEnv({ KEY: 'a\'b`c"d' }), (error: Error) =>
    error.message.includes('KEY') && !error.message.includes('b`c'));
});
```

- [ ] 手順2 `node --test test/unit/prompter.test.ts test/unit/env-file.test.ts` が失敗するのを確かめる
- [ ] 手順3 `prompter.ts` を実装する。質問ごとに `createInterface({ terminal: true })` を作って閉じ、あいだに動く SSH が端末を使えるようにする。答えと `close` のどちらか早いほうを待ち、`close` が先なら `PromptClosedError` を投げる。`secret` は、質問を書いたあとの出力を捨てる
- [ ] 手順4 `env-file.ts` を実装する。値は `'`、`` ` ``、`"` のうち値に含まれない最初のもので囲み、`parseEnv` で読み直して同じ値にならなければ失敗とする
- [ ] 手順5 `npm test` と `npm run typecheck` が通ることを確かめる
- [ ] 手順6 `feat: 端末で質問する処理と.envを書き出す処理を追加する` でコミットする

## Task 8 `init`

| 操作 | ファイル |
|---|---|
| 作る | `src/init/init.ts` |
| 変える | `src/daemon/backlog.ts`、`src/daemon/git.ts`、`src/daemon/main.ts`、`src/commands.ts`、`test/support/fake-backlog.ts` |
| テスト | `test/unit/init.test.ts`、`test/unit/backlog.test.ts` |

前のタスクから使うもの

- `Prompter`、`formatEnv`、`shellQuote`、`prepareBaseImage`、`assertNotRoot`、`Git.assertSupported`、`Git.remoteBranches`、`checkDocker`

後のタスクに渡すもの

```ts
// init.ts
export async function init(options: {
  directory: string; prompter: Prompter; baseUrlOf?: (host: string) => string;
}): Promise<void>;
// BacklogClient。getProjectId は getProject に置き換える
getProject(projectKey: string): Promise<{ id: number; projectKey: string }>;
getRepositories(projectKey: string): Promise<{ name: string; sshUrl: string }[]>;
// Git に足すメソッド
connectWithTerminal(url: string): Promise<void>;
```

- [ ] 手順1 失敗するテストを書く。`scripted(answers)` は、用意した答えを順に返し、示した文をためる `Prompter` にする。偽の `docker` と、`backlog.sshUrl` に置いたローカルのリポジトリを使う

```ts
const answers = [
  'example.backlog.jp', FakeBacklog.API_KEY, 'はい', LLM_KEY, 'PROJ', 'website',
  'ふだんの SSH の設定を使う', 'main', 'staging', 'none',
];
test('最後まで答えると、start で読める設定ができ、2つのファイルは自分だけが読める', async () => {
  await init({ directory, prompter: scripted(answers), baseUrlOf: () => backlog.url });
  const settings = await loadSettings(directory, {});
  assert.deepEqual(settings.config, {
    backlog: { host: 'example.backlog.jp' }, dataDir: join(directory, 'data'), pollSeconds: 60,
    limits: { workMinutes: 60, verifyMinutes: 15, usd: 5 },
    projects: [{ key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'none' }],
  });
  assert.deepEqual([settings.backlogApiKey, settings.llmApiKey], [FakeBacklog.API_KEY, LLM_KEY]);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, '.env'))).mode & 0o777, 0o600);
});
for (const [name, position, wrong] of [
  ['API キー', 1, 'wrong-key'], ['プロジェクト', 4, 'NONE'], ['ブランチ', 7, 'none'],
] as const) {
  test(`${name}を間違えると、理由を示して同じ質問に戻る`, async () => {
    const prompter = scripted(answersWithMistake(position, wrong));
    await init({ directory, prompter, baseUrlOf: () => backlog.url });
    await loadSettings(directory, {});
    assert.ok(prompter.reasons.length > 0);
    assert.ok(!prompter.said().includes('wrong-key'));
  });
}
test('アカウントの名前に「いいえ」と答えると、API キーの質問に戻る', async () => {
  const prompter = scripted([...answers.slice(0, 2), 'いいえ', ...answers]);
  await init({ directory, prompter, baseUrlOf: () => backlog.url });
  assert.equal(prompter.asked('AI アカウントの API キー'), 2);
});
test('鍵のファイルを選ぶと、その鍵だけを使う GIT_SSH_COMMAND を書く', async () => {
  await init({ directory, prompter: scripted(withKey(keyPath)), baseUrlOf: () => backlog.url });
  const env: NodeJS.ProcessEnv = {};
  await loadSettings(directory, env);
  assert.equal(env.GIT_SSH_COMMAND, `ssh -F /dev/null -i ${shellQuote(keyPath)} -o IdentitiesOnly=yes`);
});
for (const file of ['config.yaml', '.env']) {
  test(`${file} がすでにあれば、質問も上書きもせずに終わる`, async () => {
    await writeFile(join(directory, file), 'mine');
    const prompter = scripted([]);
    await assert.rejects(init({ directory, prompter }), new RegExp(file.replace('.', '\\.')));
    assert.equal(await readFile(join(directory, file), 'utf8'), 'mine');
  });
}
test('アカウントと鍵を選ぶときの注意と、次のコマンド、見本の場所を示す', async () => {
  const prompter = scripted(answers);
  await init({ directory, prompter, baseUrlOf: () => backlog.url });
  assert.match(prompter.said(), new RegExp(`${AI.name}[\\s\\S]*担当の課題はすべて作業の対象になります`));
  assert.match(prompter.said(), /自分の Backlog アカウントの鍵で接続すると、自分の名前で push されます/);
  assert.match(prompter.said(), /backlog-agent-runner start/);
  assert.ok(prompter.said().includes(join(packageRoot, 'images', 'examples')));
});
test('途中でやめると、何も書かない', async () => {
  const prompter = scripted([...answers.slice(0, 5), new PromptClosedError()]);
  await assert.rejects(init({ directory, prompter, baseUrlOf: () => backlog.url }), PromptClosedError);
  assert.deepEqual(await readdir(directory), []);
});
test('ベースイメージのビルドに失敗しても、設定は残る', async () => {
  await failDockerBuild();
  await assert.rejects(init({ directory, prompter: scripted(answers), baseUrlOf: () => backlog.url }));
  await loadSettings(directory, {});
});
```

`backlog.test.ts` の `getProjectId` のテストは `getProject` に変え、`getRepositories` を足す。
`FakeBacklog` は、`projectKey` と、リポジトリの一覧を返すようにする。
知らないプロジェクトのキーには404を返せるように、`projectKeys` を持たせる。

- [ ] 手順2 `node --test test/unit/init.test.ts test/unit/backlog.test.ts` が失敗するのを確かめる
- [ ] 手順3 `getProject`、`getRepositories`、`connectWithTerminal` を実装する。`connectWithTerminal` は、`git ls-remote` を `detached` を付けずに動かし、標準入力と標準エラーを端末につなぐ。環境変数は、ほかの Git の実行と同じものだけを渡す
- [ ] 手順4 `init.ts` を実装する。次の点は、設計書の表だけでは決まらない
  - ホスト名と API キーは続けて質問し、取得に失敗したときも「いいえ」のときも、ホスト名から質問し直す。2回目からは、前に入れたホスト名を標準の答えにする
  - 設定に書くプロジェクトのキーは、Backlog が返した `projectKey` にする
  - プロジェクトにリポジトリがなければ、プロジェクトの質問に戻る
  - 「ふだんの SSH の設定を使う」を選んだら、確かめる前に `process.env.GIT_SSH_COMMAND` を消す
  - 鍵のファイルは、先頭の `~/` をホームに直して絶対パスにし、読めることを確かめてから SSH に渡す
  - SSH は、`connectWithTerminal` のあとに `remoteBranches` でもう一度確かめ、あとのほうだけが失敗したら、パスフレーズのない鍵か ssh-agent が要ることを示す
  - リポジトリにブランチが1つもなければ、最初のコミットを push するよう示して終わる
  - ファイルは `wx` で書き、確認のあとに作られたものも上書きしない
- [ ] 手順5 `commands.ts` に `init` をつなぐ。標準入力が端末でなければ、理由を示して終わる
- [ ] 手順6 実際の端末で `node src/cli.ts init` を動かし、API キーが画面に出ないことと、Ctrl+C のあとに端末の表示が元に戻ることを確かめる。`HOME` は一時ディレクトリにする
- [ ] 手順7 `npm test`、`npm run typecheck`、`npm run test:docker` が通ることを確かめる
- [ ] 手順8 `feat: 質問に答えて設定を作るinitを追加する` でコミットする

## Task 9 launchd への登録

| 操作 | ファイル |
|---|---|
| 作る | `src/service/manager.ts`、`src/service/launchd.ts` |
| 変える | `package.json` |
| テスト | `test/unit/launchd.test.ts`、`test/support/service-manager.ts`、`test/service/launchd.test.ts` |

後のタスクに渡すもの

```ts
// manager.ts
export const SERVICE_NAME = 'backlog-agent-runner';
export const STOP_TIMEOUT_SECONDS = 90;
export type Registration = { command: string[]; path: string; logFile: string };
export type ServiceManager = {
  assertAvailable(): Promise<void>;
  isRegistered(): Promise<boolean>;
  runningPid(): Promise<number | undefined>;
  register(registration: Registration): Promise<void>;
  unregister(): Promise<void>; // 止まり終わるまで待つ。登録がなければ何もしない
  advice(): Promise<string | undefined>;
};
// launchd.ts
export function plistFor(name: string, registration: Registration): string;
export function launchdManager(options?: { name?: string; directory?: string }): ServiceManager;
```

- [ ] 手順1 失敗するテストを書く。本物の launchd で確かめる3件は、タスク10でも使えるように、`test/support/service-manager.ts` の `testServiceManager(manager, directory)` にまとめる。`test/service/launchd.test.ts` は macOS だけで動かし、名前は `randomUUID()` を付けたもの、`directory` は `a & b %c's` という名前を含む一時ディレクトリにする。終わったら必ず登録を消す

```ts
// test/unit/launchd.test.ts
test('plist に、コマンド、PATH、ログ、起動し直す指定を書く', () => {
  const plist = plistFor('name', { command: ['/a & b/node', '/c/cli.js', 'start'], path: '/x:/y', logFile: '/d/service.log' });
  assert.match(plist, /<string>\/a &amp; b\/node<\/string>\s*<string>\/c\/cli\.js<\/string>\s*<string>start<\/string>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/x:\/y<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(plist, /<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/);
  assert.equal(plist.match(/<string>\/d\/service\.log<\/string>/g)?.length, 2);
});

// test/support/service-manager.ts。job は directory に置き、SIGTERM から3秒後に exited と書いて0で終わるスクリプト
test('登録すると動き、強制終了すると起動し直され、消すと止まり終わるまで待つ', async (t) => {
  await manager.register(registration);
  const first = await untilPid(manager);
  process.kill(first, 'SIGKILL');
  await until(async () => { const pid = await manager.runningPid(); return pid !== undefined && pid !== first; });
  await manager.unregister();
  assert.match(await readFile(logFile, 'utf8'), /exited\n$/);
  assert.equal(await manager.isRegistered(), false);
  assert.equal(await manager.runningPid(), undefined);
});
test('動いているものを消した直後に、もう一度登録できる', async () => {
  await manager.register(registration);
  await untilPid(manager);
  await manager.unregister();
  await manager.register(registration);
  await untilPid(manager);
});
test('登録がないときに消しても、失敗しない', () => manager.unregister());
```

- [ ] 手順2 `package.json` に `"test:service": "node --test \"test/service/**/*.test.ts\""` を足し、2つのテストが失敗するのを確かめる
- [ ] 手順3 `launchd.ts` を実装する。対象は `gui/<uid>/<name>` とし、次の方法を使う
  - 登録は `launchctl bootstrap` で行い、plist は `~/Library/LaunchAgents/<name>.plist` に置く
  - 動いているかは `launchctl print` の `pid = ` の行で判断し、終了コード113は登録なしとして扱う
  - 消すときは `launchctl bootout` のあと、`print` が113を返すまで0.5秒おきに待ち、`STOP_TIMEOUT_SECONDS` に10秒足しても残っていれば失敗とする
  - 子プロセスには `PATH` と `HOME` だけを渡す
- [ ] 手順4 `npm test`、`npm run typecheck`、`npm run test:service` が通り、`launchctl list` に試した名前が残っていないことを確かめる
- [ ] 手順5 `feat: launchdに常駐を登録する処理を追加する` でコミットする

## Task 10 systemd への登録

| 操作 | ファイル |
|---|---|
| 作る | `src/service/systemd.ts`、`test/service/systemd/Dockerfile`、`test/service/systemd/scenario.ts` |
| テスト | `test/unit/systemd.test.ts`、`test/service/systemd.test.ts` |

前のタスクから使うもの

- `ServiceManager`、`Registration`、`SERVICE_NAME`、`STOP_TIMEOUT_SECONDS`

後のタスクに渡すもの

```ts
export function unitFor(registration: Registration): string;
export function systemdManager(): ServiceManager;
```

- [ ] 手順1 `systemd.test.ts` の単体テストで、unit の全文を確かめる

```ts
test('unit の特別な文字を、そのままの文字として書く', () => {
  assert.equal(unitFor({ command: ['/a b/50%/node', '/$c/cli.js', 'start'], path: '/x:/y%z', logFile: '/d e/service.log' }), `[Unit]
Description=backlog-agent-runner

[Service]
ExecStart="/a b/50%%/node" "/$$c/cli.js" "start"
Environment="PATH=/x:/y%%z"
Restart=on-failure
RestartSec=10
TimeoutStopSec=90
KillMode=mixed
StandardOutput=append:/d e/service.log
StandardError=append:/d e/service.log

[Install]
WantedBy=default.target
`);
});
```

`"` と `\` も、`\` を付けて書くことを確かめる。

- [ ] 手順2 本物の systemd を使うテストを書く。`test/service/systemd/Dockerfile` は次のとおりにし、リポジトリを読み取り専用で `/repo` に見せて、`--privileged` で起動する

```dockerfile
FROM node:26-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd \
  && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --uid 1500 runner
CMD ["/sbin/init"]
```

`scenario.ts` は、コンテナの中のユーザー `runner` で動かし、`systemdManager()` で次のことを確かめる。

  - linger を有効にする前は、`assertAvailable()` が理由を示して失敗する
  - 有効にしたあとは、`testServiceManager` の3件が通る
  - `advice()` は、linger が有効なら `undefined` を返す

- [ ] 手順3 2つのテストが失敗するのを確かめる
- [ ] 手順4 `systemd.ts` を実装する。次の方法を使う
  - unit は `~/.config/systemd/user/backlog-agent-runner.service` に置き、`daemon-reload` のあと `enable --now` で動かす
  - 使えるかは `systemctl --user show-environment` で確かめ、コマンドがない場合も、標準エラーの内容を含めて理由を示す
  - 動いているかは `show --property=MainPID --value` で確かめ、`0` は動いていないとする
  - 消すときは `disable --now` のあとにファイルを消し、`daemon-reload` を実行する
  - linger は `loginctl show-user <ユーザー名> --property=Linger --value` で確かめ、`yes` でなければ `advice()` で次の文を返す
  - 子プロセスには `PATH`、`HOME`、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS` だけを渡す

```
いまの設定では、ログアウトすると常駐も止まります。
ログアウトしたあとや、マシンが起動した直後も動かすには、次のコマンドを実行してください。管理者の権限が要ることがあります。
  loginctl enable-linger
```

- [ ] 手順5 `npm test`、`npm run typecheck`、`npm run test:service` が通ることを確かめる
- [ ] 手順6 `feat: systemdに常駐を登録する処理を追加する` でコミットする

`KillMode=mixed` にするのは、止める合図を常駐プロセスだけに送り、コンテナと Git の片付けを任せるためである。

## Task 11 `service` コマンド

| 操作 | ファイル |
|---|---|
| 作る | `src/service/service.ts` |
| 変える | `src/commands.ts` |
| テスト | `test/unit/service.test.ts` |

前のタスクから使うもの

- `ServiceManager`、`launchdManager`、`systemdManager`、`prepareImages`、`acquireLock`、`readReady`、`clearReady`、`tailOf`

後のタスクに渡すもの

```ts
export async function installService(options: {
  settings: Settings; manager: ServiceManager; command: string[]; path: string;
  readyTimeoutMs?: number; print(message: string): void;
}): Promise<void>; // readyTimeoutMs の標準は 120_000
export async function printServiceStatus(options: {
  dataDir: string; manager: ServiceManager; print(message: string): void;
}): Promise<void>;
export async function uninstallService(options: {
  directory: string; manager: ServiceManager; print(message: string): void;
}): Promise<void>;
```

- [ ] 手順1 失敗するテストを書く。`fakeManager()` は、`register` で渡されたコマンドを本当に子プロセスで動かし、0以外で終わったら0.1秒後に起動し直す。コマンドは `test/support/daemon.ts` と `FakeBacklog`、`docker` は偽物を使う

```ts
test('依頼を待ち始めたら成功とし、アカウント、ログ、止め方を示す', async () => {
  await install();
  assert.match(printed(), new RegExp(AI.name));
  assert.ok(printed().includes(join(dataDir, 'logs', 'service.log')));
  assert.match(printed(), /backlog-agent-runner service uninstall/);
});
test('1回異常終了しても、起動し直して待ち始めれば成功とする', async () => {
  backlog.failNext(500);
  await install();
  assert.equal(manager.starts, 2);
});
test('待ち始めなければ、ログの末尾を示して失敗し、登録を残さない', async () => {
  backlog.ai = undefined;
  await assert.rejects(install({ readyTimeoutMs: 2000 }), /404/);
  assert.equal(await manager.isRegistered(), false);
  assert.equal(await manager.runningPid(), undefined);
});
test('前に失敗したときのログは、今回の理由として示さない', async () => {
  await writeFile(join(dataDir, 'logs', 'service.log'), '前回の理由\n');
  backlog.ai = undefined;
  await assert.rejects(install({ readyTimeoutMs: 2000 }), (error: Error) => !error.message.includes('前回の理由'));
});
test('動いている常駐に重ねると、止まり終わってから登録し直す', async () => {
  await install();
  const first = await manager.runningPid();
  await install();
  assert.notEqual(await manager.runningPid(), first);
});
test('手で起動した start が残っていれば、登録せずに、すぐに理由を示す', async () => {
  const lock = acquireLock(directory)!;
  await assert.rejects(install(), /start が別に動いています/);
  assert.equal(manager.starts, 0);
  lock.release();
});
test('ビルドに失敗したら、動いている常駐を止めない', async () => {
  await install();
  const pid = await manager.runningPid();
  await failDockerBuild();
  await assert.rejects(install());
  assert.equal(await manager.runningPid(), pid);
});
test('API キーが、画面、ログ、登録の内容に出ない', async () => {
  await install();
  const everything = [printed(), await readFile(logFile, 'utf8'), JSON.stringify(manager.registration)].join('\n');
  assert.ok(!everything.includes(FakeBacklog.API_KEY) && !everything.includes(LLM_KEY));
});
test('状態を3つに分けて示し、ログの場所を添える', async () => {
  assert.match(await status(), /登録されていません/);
  await install();
  assert.match(await status(), /動いています/);
  await clearReady(dataDir);
  assert.match(await status(), /動いていないか、起動に失敗しています/);
});
test('uninstall は、登録を消し、設定とログを残す', async () => {
  await install();
  await uninstall();
  assert.equal(await manager.isRegistered(), false);
  assert.ok((await readdir(directory)).includes('config.yaml'));
});
```

`FakeBacklog` の `ai` が `undefined` のときは、404を返すようにする。

- [ ] 手順2 `node --test test/unit/service.test.ts` が失敗するのを確かめる
- [ ] 手順3 `installService` を、次の順で実装する
  1. `assertAvailable()` と `prepareImages(settings)`
  2. `unregister()` のあと、`acquireLock` が取れることを確かめて、すぐに放す
  3. `clearReady` を呼び、`data/logs/` を作り、`service.log` のいまの大きさを覚える
  4. `register()` のあと、`readReady` の `pid` が `runningPid()` と一致するまで、0.5秒おきに待つ
  5. 時間切れか登録の失敗なら、`unregister()` のあと、覚えた位置より後ろのログを `tailOf` に通して示し、失敗とする
  6. 成功したら、アカウントの名前、ログの場所、止め方と、`advice()` があればそれを示す
- [ ] 手順4 残りの2つを実装する。「動いています」とするのは、`readReady` の `pid` が `runningPid()` と一致したときだけにする
- [ ] 手順5 `commands.ts` に3つのコマンドをつなぐ。登録するコマンドは、`process.execPath`、`process.argv[1]` のリンクをたどった絶対パス、`start` とする。OS は `process.platform` で選び、どのコマンドも最初に `assertNotRoot()` を呼ぶ。`service uninstall` は、設定を読めなくても動くようにする
- [ ] 手順6 `npm test`、`npm run typecheck`、`npm run test:docker`、`npm run test:service` が通ることを確かめる
- [ ] 手順7 `feat: 常駐の登録と確認と解除のコマンドを追加する` でコミットする

## Task 12 決定記録と文書

| 操作 | ファイル |
|---|---|
| 変える | `docs/decisions/0002-poll-backlog-for-requests.md`、`docs/decisions/0004-nothing-carried-over-between-requests.md`、`docs/decisions/0012-how-to-pass-api-keys.md`、`docs/superpowers/specs/2026-12-24-minimal-request-to-pr-design.md`、`ROADMAP.md` |

設計書の「あわせて直す文書」のとおりに直す。
決定記録は decision-record スキルを使い、設計書やコードの名前に触れずに、本文を直接書き換える。

- [ ] 手順1 0002 の「結果」から、途中で落ちた依頼も次に拾えることと、課題の状態のほかに何も覚えなくてよいことを消し、作業中の課題だけは覚えておき、途中で止まった依頼はやり直さずに報告することを書く
- [ ] 手順2 0004 の「決定事項」の依存パッケージの項目を、取り直しを避けたいプロジェクトではイメージに入れておく、という内容に改める。表の「途中で止まっても Backlog から続きを始められる」は、頼み直せば続きから始められる、という内容にする
- [ ] 手順3 0012 に、環境変数の名前をツール専用にしたことと、専用のファイルの値を環境変数より優先することを書き、常駐プロセスがファイルを読むようになるまでの扱いと、名前をまだ決めていないという記述を消す
- [ ] 手順4 最小構成の設計書を、設計書が挙げた3つの部分について直す。「分かっている制限」の、常駐プロセスを2つ動かしたときの項目は、別のユーザーか別のマシンで動かした場合に限る内容へ改める
- [ ] 手順5 `ROADMAP.md` の「導入の手間を減らす」を消し、「次にやること」に、コンテナからの通信をプロキシで制限することと、npm に公開することを加える
- [ ] 手順6 yomiyasu で推敲し、`node .claude/skills/decision-record/scripts/check-decisions.mjs` が通ることと、`BACKLOG_API_KEY`、`package-lock.json`、`images/node` への古い言及が残っていないことを `git grep` で確かめる
- [ ] 手順7 `docs: 常駐とAPIキーの扱いを決定記録と設計書に反映する` でコミットする

## Task 13 実際のマシンでの確認

ユーザーに用意してもらうもの

- テスト用の Backlog プロジェクトと、AI アカウントの Backlog の API キー
- AI アカウントに登録した SSH の鍵
- 支出の上限を付けた LLM の API キー
- ログインし直しと再起動ができる macOS と Linux のマシン

API キーは、ユーザーが `init` に直接入力する。
Backlog への書き込みは、テスト用プロジェクトだけにする。
Linux のマシンを用意できなければ、手順3と手順5は確かめていないと報告する。

- [ ] 手順1 `npm pack` で作ったファイルを `npm install -g` で入れ、`init`、`start`、`service install` を順に実行し、テスト用の課題から PR ができることを確かめる
- [ ] 手順2 macOS でログインし直し、`service status` が動いていることを示すのを確かめる
- [ ] 手順3 Linux で手順1を行い、linger を有効にして再起動し、ログインせずに依頼が処理されることを確かめる
- [ ] 手順4 Docker を止めたまま常駐を起動し、あとから Docker を起動すると、依頼を待ち始めることを確かめる
- [ ] 手順5 Linux で、Chromium の見本を使うプロジェクトの作業が動くことを確かめる
- [ ] 手順6 作業の途中で常駐プロセスを `kill -9` で止め、OS が起動し直して、途中で止まったことが課題に報告されるのを確かめる
- [ ] 手順7 見つかった問題を直し、確かめた OS の版と結果をユーザーに報告する
