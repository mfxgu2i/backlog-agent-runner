# コンテナからの通信をプロキシで制限する実装計画

> エージェントで実装するときは、superpowers:subagent-driven-development か superpowers:executing-plans のスキルを使い、タスクごとに進める。
> 進み具合は、各手順のチェックボックス（`- [ ]`）で管理する。

## 目標

作業と検証のコンテナが、許可した通信先にだけ接続できるようにする。
LLM の API キーはコンテナに渡さず、プロキシが付けるようにする。

## 作り方

先にベースイメージの中で Squid を動かし、通信先の判定と LLM の API の中継を単体で確かめる。
次に、分離したネットワークとプロキシを用意して片付ける `src/daemon/proxy.ts` を作り、最後に作業と検証のコンテナをその内側へ移す。
API キーを探す処理は、API キーがコンテナに入らなくなってから消す。

使うのは、今と同じ Node.js 26、TypeScript、zod、Docker と、Debian のパッケージの `squid-openssl`（6.13）だけにする。

## 設計書

[コンテナからの通信をプロキシで制限する設計](../specs/2026-12-29-egress-proxy-design.md)。
実装する人は、設計書とこの計画の両方を読む。

## 全体の制約

- Docker は 28.0 以降を必要とする
- 既定で許可する通信先は `registry.npmjs.org` だけにする
- 接続できるポートは 80 と 443 だけにする
- LLM の API キーを、作業と検証のコンテナ、Docker の引数、ログのどれにも出さない
- プロキシを用意できないときに、コンテナを外と直接つながない
- npm の依存パッケージを増やさない
- 頼まれていない分岐や再試行を足さず、エラーを握りつぶさない
- コードのコメントは、ないと読む人が判断を誤ることだけに書く
- 実在の案件、プロジェクトキー、URL、個人の名前をリポジトリに書かない
- コミットメッセージは `<type>: <subject>` の1行だけにする
- 単体テストと Docker を使うテストを、同時に動かさない
- push は、そのつどユーザーの承認を取る

## 試して分かったこと

2026-12-29 に、使い捨てのコンテナで次のことを確かめた。
タスクの中の設定とコマンドは、この結果に合わせてある。

- Debian の `squid`（GnuTLS 版）は、LLM の API への TLS の接続に失敗して 503 を返す。`squid-openssl` なら、偽のキーに対する LLM の API の 401 が返る
- `docker create` では、標準の `bridge` と自作のネットワークを同時に指定できない。`bridge` で作ってから `docker network connect` でつなぐ
- `http_port` にネットワークでの別名（`proxy`）を書くと、分離したネットワークの側だけで待ち受ける。アドレスを書かないと、同じマシンのほかのコンテナも、標準のネットワークから中継を使える
- `accel` に `no-vhost` を付けないと、作業のコンテナが送った `Host` がそのまま LLM の API に届く
- 中継のポートに Squid の管理用の URL（`/squid-internal-mgr/info` など）を送ると、応答が返る。API キーは含まれないが、`http_access deny manager` で断る
- `docker rm --force` は、コンテナがなくても成功する。`docker network rm` は、ネットワークがないと失敗する

## 見落としやすい入力

設計書に書いていないが、使ううちに当たりやすいものを挙げる。
それぞれ、括弧のタスクでテストする。

- `allowedHosts` に `https://` で始まる URL、ポート付きの名前、`.example.com` を書いたら、起動するときに断る。Squid は、先頭が `.` の名前をすべてのサブドメインの許可と読む（タスク1）
- インターネットとローカルネットワークの両方のアドレスを返す名前は断る（タスク2）
- IPv4 のプライベートアドレスを埋め込んだ IPv6 のアドレスや、IPv6 のローカルのアドレスだけを返す名前は断る（タスク2）
- 画像を含む大きな要求、`retry-after` の付いた 429、少しずつ届く応答は、中継でそのまま通る（タスク2）
- 同じマシンで動くほかのコンテナは、標準のネットワークからプロキシに接続できない（タスク2）

## ファイルの分担

| ファイル | 役割 |
|---|---|
| `src/daemon/config.ts` | `allowedHosts` を読む |
| `src/daemon/container.ts` | コンテナの起動と片付け、Docker の版の確認 |
| `src/daemon/proxy.ts`（新規） | 分離したネットワークとプロキシを用意し、その内側でコンテナを動かし、終わったら消す |
| `src/daemon/images.ts` | プロキシに使うベースイメージの ID も返す |
| `src/daemon/steps.ts`、`src/daemon/verify.ts` | 作業と検証のコンテナを、プロキシの内側で動かす |
| `src/daemon/main.ts` | 起動するときに、残ったネットワークも消す |
| `src/container/run-agent.ts` | Claude Code の接続先を、プロキシの中継に向ける |
| `images/base/squid.conf`（新規） | 通信先の判定とログの形式 |
| `images/base/llm-relay.conf`（新規） | LLM の API の中継。接続先とヘッダーの名前もここに書く |
| `images/base/run-proxy`（新規） | 環境変数の値を設定に加え、Squid を起動する |

中継の設定を `squid.conf` から分けるのは、検証のコンテナに付けるプロキシに読み込ませないためである。

## タスク1: 設定と Docker の版を確かめる

ファイル

- 変更 `src/daemon/config.ts:12-15`、`src/daemon/container.ts:78-80`、`config.example.yaml`、`test/support/fixtures.ts:12`、`test/support/fake-docker.ts`
- テスト `test/unit/config.test.ts`、`test/unit/main.test.ts`、`test/unit/init.test.ts`

作るもの

- `ProjectConfig` に `allowedHosts: string[]`（省くと `[]`）
- `checkDocker(): Promise<void>` は名前を変えず、版も確かめる

手順

- [ ] `config.test.ts` に、失敗するテストを書く

```ts
const withHosts = (...hosts: string[]) => example.replace(/^( +)verify:/m, `$1allowedHosts: ${JSON.stringify(hosts)}\n$1verify:`);

test('allowedHosts は省けて、省くと空になる', ...);          // []
test('allowedHosts にホスト名を書ける', ...);                 // ['repo.packagist.org', 'xn--eckwd4c7c.xn--zckzah'] がそのまま返る
for (const host of [
  'https://example.com', 'example.com/', 'example.com:8443', '.example.com', '*.example.com', 'example.com.',
  '192.0.2.1', '[2001:db8::1]', '2001:db8::1', '0x7f.1', 'localhost', 'a b.example.com', '',
]) test(`allowedHosts に「${host}」は書けない`, ...);          // /allowedHosts/ と /ホスト名だけを書いてください/ に一致するエラー
```

- [ ] `main.test.ts` と `init.test.ts` に、Docker の版のテストを書く。`docker version` が返す値と結果は次のとおり

| 返す値 | 結果 |
|---|---|
| `27.5.1` | `Docker 28.0 以降が必要です（現在は 27.5.1）` で失敗する。`start` は Backlog を呼ばず、`init` は質問をしない |
| `28.0.0`、`29.1.0-rc.1` | 先へ進む |
| `dev` | `Docker 28.0 以降が必要です（現在は dev）` で失敗する |

- [ ] 今ある偽の Docker に、`version` への応答として `28.0.0` を足す（`main.test.ts` の `fakeDocker` と、`command('docker', ...)` で置き換えている箇所、`test/support/fake-docker.ts`）
- [ ] `node --test test/unit/config.test.ts test/unit/main.test.ts test/unit/init.test.ts` を実行し、足したテストだけが落ちることを確かめる
- [ ] 実装する
  - ホスト名は `/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/i` で確かめ、`ホスト名だけを書いてください（IP アドレス、ワイルドカード、URL、ポートは書けません）` と断る
  - 版は `docker version --format '{{.Server.Version}}'` で調べ、先頭の数字が28以上であることを確かめる
- [ ] `config.example.yaml` の `PROJ` に `allowedHosts` を加え、`repo.packagist.org` を書く
- [ ] `npm run typecheck`、`npm run lint`、`npm test` が通ることを確かめる
- [ ] コミットする（`feat: 追加で許可する通信先の設定を読み、Dockerの版を確かめる`）

## タスク2: ベースイメージで Squid を動かす

ファイル

- 作成 `images/base/squid.conf`、`images/base/llm-relay.conf`、`images/base/run-proxy`
- 作成 `test/docker/squid.test.ts`、`test/support/upstream.ts`、`test/support/upstream-server.ts`
- 変更 `images/base/Dockerfile`、`test/docker/package.test.ts`

作るもの

- コンテナのコマンド `run-proxy`。次の環境変数を受け取り、`proxy` という別名のアドレスで待ち受ける

| 環境変数 | 値 |
|---|---|
| `ALLOWED_HOSTS` | 許可するホスト名を空白で区切ったもの |
| `LLM_API_KEY` | LLM の API キー。なければ中継しない |

| ポート | 役割 |
|---|---|
| 3128 | `CONNECT` と、暗号化されていない HTTP の要求 |
| 3129 | LLM の API の中継。`LLM_API_KEY` があるときだけ待ち受ける |

`images/base/squid.conf` の全文は次のとおりにする。

```
http_port proxy:3128

acl allowed_hosts dstdomain -n "/tmp/proxy/allowed-hosts"
acl web_ports port 80 443
acl non_public dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12
acl non_public dst 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15
acl non_public dst 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
acl non_public dst ::/128 ::1/128 64:ff9b::/96 64:ff9b:1::/48 100::/64 2001::/23 2001:db8::/32
acl non_public dst 2002::/16 3fff::/20 5f00::/16 fc00::/7 fe80::/10 fec0::/10 ff00::/8
acl allowed annotate_transaction verdict=許可
acl denied annotate_transaction verdict=拒否

include /tmp/proxy/llm-relay.conf

# 名前の解決だけでも外の DNS サーバーに内容が届くので、dst を使う判定は allowed_hosts より後ろに置く
http_access deny !allowed_hosts denied
http_access deny !web_ports denied
http_access deny non_public denied
http_access allow allowed

cache deny all
cache_mem 0
via off
forwarded_for delete
max_filedescriptors 4096
visible_hostname proxy
pid_filename none
coredump_dir none
pinger_enable off
shutdown_lifetime 0 seconds
debug_options ALL,0
cache_log /dev/stderr

logformat traffic %{%Y-%m-%dT%H:%M:%S}tg.%03tuZ 通信 %'note{verdict} %>rd:%>rP
acl has_request has request
access_log stdio:/dev/stdout logformat=traffic has_request
```

`images/base/llm-relay.conf` の全文は次のとおりにする。

```
http_port proxy:3129 accel no-vhost defaultsite=api.anthropic.com name=relay
cache_peer api.anthropic.com parent 443 0 no-query no-digest originserver tls name=llm
acl relay myportname relay
cache_peer_access llm allow relay
cache_peer_access llm deny all
never_direct allow relay
request_header_access X-Api-Key deny relay
request_header_access Authorization deny relay
request_header_add X-Api-Key "@LLM_API_KEY@" relay
http_access deny manager
http_access allow relay
logformat relayed %{%Y-%m-%dT%H:%M:%S}tg.%03tuZ 通信 許可 api.anthropic.com:443
access_log stdio:/dev/stdout logformat=relayed relay
access_log none relay
```

`images/base/run-proxy` の全文は次のとおりにする。

```sh
#!/bin/sh
set -eu
umask 077
mkdir /tmp/proxy
printf '%s\n' $ALLOWED_HOSTS > /tmp/proxy/allowed-hosts
: > /tmp/proxy/llm-relay.conf
if [ -n "${LLM_API_KEY:-}" ]; then
  sed "s/@LLM_API_KEY@/$LLM_API_KEY/" /opt/agent/images/base/llm-relay.conf > /tmp/proxy/llm-relay.conf
fi
exec squid -N -f /opt/agent/images/base/squid.conf
```

### 手順: 試験用のサーバー

- [ ] `test/support/upstream-server.ts` を書く。`node:26-trixie-slim` のコンテナで動かし、HTTPS（443）と DNS（UDP の 53）の要求に応える。受けた要求と DNS の問い合わせは、1行ずつ標準出力に書く

| HTTPS のパス | 応答 |
|---|---|
| `/stream` | 500ミリ秒おきに4回に分けて返す |
| `/429` | `retry-after: 7` を付けて 429 を返す |
| そのほか | 受けたメソッド、パス、ヘッダー、本文の長さを JSON で返す |

| DNS の名前 | 応答 |
|---|---|
| `mixed.test` | A で `93.184.215.14` と `10.0.0.5` |
| `mapped.test` | AAAA で `::ffff:10.0.0.5` |
| `ula.test` | AAAA で `fd00::1` |
| `private.test` | A で `192.168.0.1` |
| そのほか | 該当なし |

- [ ] `test/support/upstream.ts` に、次の関数を書く

```ts
// 試験用のサーバー、分離したネットワーク、プロキシを起動し、t.after で消す
export async function startProxyWithUpstream(t: TestContext, options: { allowedHosts: string[]; llmApiKey?: string }): Promise<{
  runClient(script: string): Promise<string>;      // 分離したネットワークだけにつないだコンテナで Node.js のスクリプトを動かし、標準出力を返す
  proxyLog(): Promise<string>;
  upstreamLog(): Promise<string>;
  proxyAddressOnBridge: string;
}>;
```

  - プロキシのイメージは、`buildBaseImage` で作ったベースイメージにする
  - 証明書は、ホストの `openssl` で `api.anthropic.com` の自己署名のものを作り、プロキシの `/etc/ssl/certs/ca-certificates.crt` に読み取りだけで見せる
  - プロキシには `--add-host api.anthropic.com:<サーバーのアドレス>` と `--dns <サーバーのアドレス>` を付け、作業のコンテナと同じ権限の制限を付ける

### 手順: 判定と中継

- [ ] `squid.test.ts` に、通信先の判定の失敗するテストを書く。`allowedHosts` は `registry.npmjs.org`、`mixed.test`、`mapped.test`、`ula.test`、`private.test` にし、`CONNECT` の応答の1行目を比べる

| 通信先 | 期待する結果 |
|---|---|
| `unlisted-secret.test:443` | 403。DNS の問い合わせに `unlisted-secret` が出ない |
| `sub.registry.npmjs.org:443`、`api.anthropic.com:443` | 403 |
| `registry.npmjs.org:22` | 403 |
| `mixed.test:443`、`mapped.test:443`、`ula.test:443`、`private.test:443` | 403 |
| `93.184.215.14:443`、`[::1]:443`、`[::ffff:10.0.0.5]:443` | 403 |

- [ ] 逆引きのテストを書く。DNS に `14.215.184.93.in-addr.arpa` の PTR として `registry.npmjs.org` を足し、`93.184.215.14:443` が 403 になることを確かめる
- [ ] 本物の DNS を使うプロキシで、`https://registry.npmjs.org/-/ping` に 200 が返ることを確かめるテストを書く
- [ ] ログのテストを書く
  - 許可した通信と断った通信が、`<日時> 通信 許可 <ホスト>:<ポート>` と `<日時> 通信 拒否 <ホスト>:<ポート>` の1行ずつになる
  - `GET http://unlisted.test/path?token=secret` を送っても、ログに `path` と `secret` が出ない
- [ ] 中継のテストを書く。API キーは `sk-ant-test_KEY-1` にする
  - `x-api-key: dummy` と `authorization: Bearer x` を付けた `POST /v1/messages?beta=true` で、サーバーに届く `x-api-key` が `sk-ant-test_KEY-1`、`host` が `api.anthropic.com` になり、`authorization` が届かない
  - `/stream` の4つの部分が、1秒以上の幅で分かれて届く
  - `/429` の状態、`retry-after`、本文がそのまま返る
  - 20MB の本文が欠けずに届く
  - `GET http://evil.test/` を中継のポートに送っても、接続先は `api.anthropic.com` のままになる
  - `/squid-internal-mgr/info` が 403 になる
  - `Max-Forwards: 0` を付けた `TRACE` の応答とプロキシのログに、API キーが含まれない
  - `allowedHosts` に `api.anthropic.com` を加えたプロキシでも、3128 を通した要求には API キーが付かない
- [ ] `LLM_API_KEY` がなければ、3129 への接続が `ECONNREFUSED` になるテストを書く
- [ ] 標準のネットワークにつないだ別のコンテナから、`proxyAddressOnBridge` の 3128 と 3129 への接続が、どちらも `ECONNREFUSED` になるテストを書く
- [ ] `node --test test/docker/squid.test.ts` を実行し、`run-proxy` がないために落ちることを確かめる
- [ ] 設定と `run-proxy` を書き、`images/base/Dockerfile` を直す
  - 最初の `apt-get install` に `squid-openssl` を加え、その上に `# GnuTLS 版の squid では、LLM の API への TLS の接続に失敗する` と書く
  - 2つの設定を `/opt/agent/images/base/` に、`run-proxy` を権限755で `/usr/local/bin/` に置く
- [ ] `package.test.ts` の、パッケージに入っているべきファイルに、この3つを加える
- [ ] `node --test test/docker/squid.test.ts` と `node --test test/docker/image.test.ts` が通ることを確かめる
- [ ] コミットする（`feat: 通信先を絞り、LLMのAPIを中継するプロキシをベースイメージに入れる`）

## タスク3: 分離したネットワークとプロキシを用意して片付ける

ファイル

- 作成 `src/daemon/proxy.ts`、`test/unit/proxy.test.ts`、`test/docker/proxy.test.ts`
- 変更 `src/daemon/container.ts:12-35,60-76`

使うもの

- タスク2の `run-proxy` と、ポート 3128、3129

作るもの

```ts
// container.ts。network は 'none' かネットワークの名前にする
export type ContainerOptions = { /* 今と同じ */ network: string };
export function createArguments(options: Omit<ContainerOptions, 'timeoutMs' | 'log'>): string[];
export function removeContainer(name: string, ended: PromiseSettledResult<unknown>): Promise<void>;   // 消せなければ ContainerNotRemovedError

// proxy.ts
export type ProxySettings = { image: string; allowedHosts: string[]; llmApiKey?: string };
export function runContainerBehindProxy(
  container: Omit<ContainerOptions, 'network'>, proxy: ProxySettings, stopSignal?: AbortSignal,
): Promise<ContainerResult>;
export function removeLeftoverNetworks(label: string): Promise<void>;
```

ネットワークとプロキシのコンテナの名前は、どちらも `<コンテナの名前>-proxy` にする。
Docker のコマンドは、次の順に呼ぶ。

1. `network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated --opt com.docker.network.bridge.gateway_mode_ipv6=isolated --label <ラベル> <名前>`
2. `create`。引数は `createArguments` で作り、`network` は `bridge`、`memoryGb` は `0.5`、`mounts` は空、`command` は `run-proxy` にする
3. `network connect --alias proxy <名前> <名前>`
4. `start <名前>`
5. `logs --follow <名前>`。動かしたまま、出力を `log.output` でログに書く
6. `exec <名前> timeout 30 bash -c 'until : 2>/dev/null > /dev/tcp/proxy/3128; do sleep 0.1; done'`
7. `runContainer` で、元のコンテナを動かして消す
8. `rm --force <名前>` のあと、`logs` が終わるのを待つ
9. `network rm <名前>`

`ALLOWED_HOSTS` は、`registry.npmjs.org` に `allowedHosts` を加え、重なりを除いたものにする。
元のコンテナの環境変数には、次の値を加える。

| 名前 | 値 |
|---|---|
| `HTTP_PROXY`、`HTTPS_PROXY`、`http_proxy`、`https_proxy` | `http://proxy:3128` |
| `NO_PROXY`、`no_proxy` | `proxy,localhost,127.0.0.1,::1` |
| `NODE_USE_ENV_PROXY` | `1` |
| `LLM_BASE_URL` | `http://proxy:3129`。`llmApiKey` があるときだけ加える |

手順

- [ ] `proxy.test.ts`（単体）に、偽の Docker を使う失敗するテストを書く
  - 上の順にコマンドを呼び、元のコンテナの `--network` が分離したネットワークの名前だけになる
  - API キーは、プロキシの `create` の環境変数にだけあり、すべての引数と、元のコンテナの環境変数にはない
  - `llmApiKey` がなければ、`LLM_API_KEY` も `LLM_BASE_URL` も渡さない
  - 1から6のどれが失敗しても、元のコンテナの `create` を呼ばず、`通信を制限するプロキシを用意できません: ` で始まるエラーになり、`rm` と `network rm` を呼ぶ
  - プロキシの `rm` が失敗したら、`ContainerNotRemovedError` になる
  - `network rm` が失敗しても、元のコンテナの結果を返し、`ネットワーク <名前> を消せません: ` で始まる行をログに残す
  - `docker logs` が API キーを出力しても、ログでは `***` になる
  - `removeLeftoverNetworks` は、同じラベルのネットワークだけを `network rm` に渡し、なければ何も消さない
- [ ] `proxy.test.ts`（Docker）に、失敗するテストを書く。プロキシにはベースイメージを使う
  - コンテナから `https://registry.npmjs.org/-/ping` に 200 が返り、`https://example.com` は断られる
  - `allowedHosts: ['example.com']` なら、`https://example.com` に 200 が返る
  - プロキシの環境変数を消したコンテナから、次のどこにも接続できない
    - `1.1.1.1:443`
    - 標準のネットワークのゲートウェイ
    - ホストで待ち受けたサーバー（`host.docker.internal` と、ホストのローカルネットワークのアドレス）
  - 3129 には、`llmApiKey` を渡したときだけ接続できる
  - プロキシも、特権がなく、メモリの上限が 0.5GB で、マウントがない（`docker inspect` で比べる）
  - 正常に終わったとき、時間切れのとき、`stopSignal` で止めたときのどれでも、終わったあとにコンテナとネットワークが残らない
- [ ] `node --test test/unit/proxy.test.ts` を実行し、落ちることを確かめてから実装する
- [ ] `npm run typecheck`、`npm run lint`、`npm test` が通ることを確かめてから、`node --test test/docker/proxy.test.ts test/docker/container.test.ts` が通ることを確かめる
- [ ] コミットする（`feat: 分離したネットワークとプロキシの内側でコンテナを動かす処理を加える`）

## タスク4: 作業と検証のコンテナをプロキシの内側へ移す

ファイル

- 変更 `src/daemon/images.ts:62-86`、`src/daemon/main.ts:79,88-100`、`src/daemon/steps.ts:27-64,107-160`、`src/daemon/verify.ts:14-26`
- 変更 `src/container/run-agent.ts:30-47`、`images/base/common-rules.md`
- 変更 `test/docker/fake-agent/claude.ts`、`test/support/flow.ts`
- テスト `test/unit/images.test.ts`、`test/unit/main.test.ts`、`test/unit/steps.test.ts`、`test/unit/run-agent.test.ts`、`test/docker/images.test.ts`、`test/docker/image.test.ts`、`test/docker/verify.test.ts`、`test/docker/flow.test.ts`

使うもの

- タスク1の `ProjectConfig.allowedHosts`
- タスク3の `runContainerBehindProxy`、`ProxySettings`、`removeLeftoverNetworks`

作るもの

- `prepareImages(...): Promise<{ base: string; projects: Map<string, string> }>`
- `createSteps` の引数に `proxyImage: string`
- `verify` の引数に `proxy: ProxySettings`

`images/base/common-rules.md` では、「作業の範囲」の次に、次の節を加える。

```markdown
## 外との通信

- 外への通信は許可された通信先に限られ、ほかの通信先にはプロキシが 403 を返す
- 接続できないために確かめられなかったことは、`submit` の `openItems` に書く
- 接続できないと作業を進められないときは、`ask` で伝える
```

### 手順: 単体テストと実装

- [ ] `steps.test.ts` に、失敗するテストを書く
  - 作業のプロキシには、依頼のプロジェクトの `allowedHosts` と API キーが渡り、`config` にあるほかのプロジェクトの `allowedHosts` は渡らない
  - 検証のプロキシには、同じ `allowedHosts` が渡り、API キーは渡らない
  - 作業のコンテナの環境変数に `LLM_API_KEY` がなく、`LLM_BASE_URL` が `http://proxy:3129` になる
  - どちらのプロキシも `proxyImage` で動き、取り出しのコンテナの `--network` は `none` のままになる
  - `verify` が `none` なら、ネットワークもプロキシも作らない
- [ ] `run-agent.test.ts` を直す
  - `ANTHROPIC_BASE_URL` が `LLM_BASE_URL` の値になり、`ANTHROPIC_API_KEY` が `sent-by-proxy` になる
  - `--settings` が `{"enableAllProjectMcpServers":true,"skipWebFetchPreflight":true,"attribution":{"commit":"","pr":""}}` になる
- [ ] `main.test.ts` に、失敗するテストを書く
  - 起動するときに、残ったコンテナの `rm` のあとで `network ls --quiet --filter label=<ラベル>` と `network rm` を呼ぶ
  - 残ったネットワークを消せなければ、理由を標準エラーに出して起動を続ける
  - プロキシの受け付けを待つあいだ（`exec` の途中）に SIGTERM を受けたら、コンテナを消し、途中で止まったことを報告して終わる
- [ ] `images.test.ts`（単体と Docker）を、新しい戻り値に合わせる
- [ ] 落ちることを確かめてから実装する。依頼を始める前の `assertImageExists` は、プロジェクトのイメージとベースイメージの両方で呼ぶ
- [ ] `npm run typecheck`、`npm run lint`、`npm test` が通ることを確かめる

### 手順: Docker のテスト

- [ ] `fake-agent/claude.ts` から `llmKey` と `commitKey` の筋書きを消し、`seen.json` に環境変数をすべて書く。`flow.test.ts` では、API キーを含むコミットのテストを消し、`submit` のテストを次のように直す
  - `seen.env` の値に、LLM の API キーも Backlog の API キーもない
  - PR の件名と説明、課題への報告は、伏せ字のない文になる
- [ ] `fake-agent/claude.ts` に `useNetwork` の筋書きを加える。`https://registry.npmjs.org/-/ping` と `https://example.com` に `fetch` し、状態か失敗の理由を `report` に入れて `submit` する
- [ ] `flow.ts` の `setUp` に `allowedHosts` を加え、`assertNothingLeft` で、同じラベルのネットワークが残っていないことも確かめる
- [ ] `flow.test.ts` に、`useNetwork` を使うテストを書く
  - 既定では、`registry.npmjs.org` に接続でき、`example.com` は断られ、依頼のログに `通信 許可 registry.npmjs.org:443` と `通信 拒否 example.com:443` がある
  - `allowedHosts: ['example.com']` なら、作業からも、`verify` に書いた `fetch` からも `example.com` に接続できる
- [ ] `verify.test.ts` の「外につながる」テストを、検証コマンドから `registry.npmjs.org` に接続でき、`proxy:3129` には接続できないテストに置き換える
- [ ] `image.test.ts` で `run-agent` に渡す `LLM_API_KEY=dummy` を、`LLM_BASE_URL=http://proxy:3129` に置き換える
- [ ] `npm run test:docker` が通ることを確かめる
- [ ] コミットする（`feat: 作業と検証のコンテナの通信をプロキシで制限し、LLMのAPIキーを渡さない`）

## タスク5: 要らなくなった API キーの確認を消す

ファイル

- 変更 `src/daemon/git.ts:16,105-127,151-209`、`src/daemon/secret.ts:18-28`、`src/daemon/steps.ts:55,157-168`
- 削除 `test/unit/secret.test.ts`
- テスト `test/unit/git.test.ts:38,120,213-270,436-447`、`test/unit/steps.test.ts`、`test/docker/bundle.test.ts:46`

消すもの

- `Git.importCommits` の引数の `llmApiKey` と、`#assertKeyNotIncluded`
- `includesSecret`
- `steps.ts` の `clean` のうち、`hideSecret` で伏せる部分。制御文字を除く `stripControlCharacters` は残す

残すもの

- `RequestLog` が、ログと出力の末尾で API キーを伏せる処理
- `BacklogClient` が、エラーの文で Backlog の API キーを伏せる処理

手順

- [ ] `steps.test.ts` で、PR の件名と説明、課題への報告の期待値を、伏せ字のない文に直す。`report` に渡した失敗の理由が、ログでは伏せられるテストは残す
- [ ] `git.test.ts` から、API キーを探すテストと `llmApiKey` を消し、`node --test test/unit/git.test.ts test/unit/steps.test.ts` で、`steps.test.ts` の直したテストが落ちることを確かめる
- [ ] 処理を消す。`#stream` を使う箇所が `#run` だけになるので1つにまとめ、`RunOptions` の `input` も消す
- [ ] `grep -rn "includesSecret\|assertKeyNotIncluded" src test` が何も出さないことを確かめる
- [ ] `npm run typecheck`、`npm run lint`、`npm test` が通ることを確かめてから、`npm run test:docker` が通ることを確かめる
- [ ] コミットする（`refactor: コンテナに渡さなくなったLLMのAPIキーを探す処理を消す`）

## タスク6: ほかのドキュメントを合わせる

ファイル

- 変更 `docs/superpowers/specs/` の4つの設計書、`ROADMAP.md`

手順

- [ ] プロキシの設計書に、実装で決めたことを加える
  - Debian のパッケージは `squid-openssl` にすることと、その理由
  - 構成の表に `images/base/llm-relay.conf`
  - プロキシは、分離したネットワークの側だけで待ち受けること
- [ ] 最小構成の設計書（`2026-12-24-minimal-request-to-pr-design.md`）を合わせる
  - 設定の例と表に `allowedHosts` を加える
  - 前提と作業のコンテナの説明を、通信はプロキシで制限し、秘密の値は渡さないという内容に直し、プロキシの設計書にリンクする
  - 取り込みの手順から、API キーを確かめる項目とその説明を消す
  - 「分かっている制限」から、通信を制限しないことと、API キーがコミットやログに残ることの項目を消し、利用料の項目を中継に合わせる
- [ ] npm で配布するための設計書（`2026-12-26-npm-distribution-design.md`）に、`init` と `start` で Docker 28.0 以降かを確かめることを加え、「公開する前に行うこと」からプロキシを消す
- [ ] 過去の課題とドキュメントの設計書（`2026-12-27-project-search-design.md:239`）から、通信をまだ制限していないという文を消す
- [ ] `ROADMAP.md` を直す
  - 「コンテナからの通信をプロキシで制限する」を消す
  - コンテナに渡す秘密の値は、今は1つもないという説明に直す
  - 「npm に公開する」から、プロキシを待つという条件を消す
- [ ] `grep -rn "テスト用の課題だけ\|テスト用プロジェクトの課題だけ" docs/superpowers/specs ROADMAP.md` で残った箇所を書き出し、タスク7が済むまで残す
- [ ] コミットする（`docs: 通信の制限に設計書とロードマップを合わせる`）

## タスク7: 本物の LLM の API で確かめる

テスト用プロジェクトの課題に書き込み、LLM の利用料もかかるので、始める前にユーザーの承認を取る。

手順

- [ ] 動かすベースイメージの `/opt/agent` と `run-proxy` が、このブランチの内容と同じであることを確かめる。同じ版のイメージがあると作り直されないので、違えば作り直す
- [ ] 依頼から PR の作成までが、今と同じように通ることを確かめる
- [ ] エージェントが、`npm ci` で依存パッケージを取得し、`allowedHosts` に書いたページを `WebFetch` で読めることを確かめる
- [ ] 許可していないページを見るように課題で頼み、見られなかったことが、報告の「確認してほしいこと」か質問で伝わることを確かめる
- [ ] 見本の Dockerfile で足した Chromium と Composer が、プロキシ越しに外と通信できることを確かめる
- [ ] 作業中の `docker inspect` で、作業のコンテナの環境変数に API キーがないことを確かめる
- [ ] 終わったあとに、コンテナとネットワークが残っていないことを確かめる
- [ ] タスク6で書き出した「テスト用の課題だけを処理する」という制限を消してよいかをユーザーに確かめ、承認されたら消してコミットする（`docs: 処理する課題をテスト用に限る記述を消す`）
- [ ] 結果をユーザーに報告する。Linux の常駐マシンでは確かめていないことも伝える
