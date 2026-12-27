# 依頼の受け渡しと報告の細部を直す実装計画

> エージェントで実装するときは、superpowers:executing-plans のスキルを使い、タスクごとに進める。

## 目標

依頼者が直した内容や途中での取り消しを尊重し、依頼者に分かる形で結果を返す。

## 作り方

常駐プロセスの処理の流れは変えず、資料、要求の受け付け、作業中の見張り、報告の4か所に手を入れる。
テストを先に書き、失敗を確かめてから実装する。

## 設計書

[依頼の検知から PR の作成までを通す最小構成の設計](../specs/2026-12-24-minimal-request-to-pr-design.md)。

## 全体の制約

- 依存パッケージを増やさない
- 頼まれていない分岐や再試行を足さず、エラーを握りつぶさない
- `repo/` の `.git` を常駐マシンの Git で読まない
- API キーを、ログ、課題、PR に出さない
- コミットは1つのタスクにつき1つにする

## 見落としやすい入力

| 入力 | 期待する動き | 確かめるタスク |
|---|---|---|
| 日本語のファイル名の、コミットし忘れた変更 | 名前がそのまま読める形でエージェントに返る | 1 |
| ブランチから外れた状態（detached HEAD）でのコミット | 課題用ブランチでないとして断る | 1 |
| 作業中に、課題を取得する API が1回失敗する | 作業を続ける | 3 |
| 作業中に担当者を別のユーザーに変え、そのあと作業が失敗する | コメントだけ付け、担当者を変えない | 3 |
| `logs/` にある、依頼のログではないファイル | 消さない | 8 |

## タスク

### 1. コミットし忘れた変更があれば、`submit` を断る

- `src/daemon/uncommitted.ts` に `findUncommitted({ repository, branch, ...container }): Promise<string | undefined>` を作る。返すのはエージェントに見せる理由
- コンテナの条件は `bundle.ts` と同じにし、`git status --porcelain` と `git branch --show-current` を動かす
- `RequestInbox` の2つ目の引数に `findProblem(request: AgentRequest): Promise<string | undefined>` を足し、理由が返れば受け付けない
- `test/unit/inbox.test.ts`、`test/docker/uncommitted.test.ts`、`test/docker/flow.test.ts` で確かめる

### 2. PR の今の件名と説明を渡す

- 資料の `pull-request-comments.md` を `pull-requests.md` に変え、`src/daemon/pull-requests.ts` の `writePullRequests` が書く
- `PullRequest` に `summary` と `description` を足す
- `src/shared/exchange.ts` の `title` と `description` の説明に、今の内容をもとに書くことと、自動で付く行を書かないことを足す

### 3. 作業中に担当者が変わるか課題が完了したら、push せずに止める

- `backlog.ts` に `isRequested(issue, ai)` と `BacklogClient.comment(issueKey, content)` を足す
- `Steps` に `isCancelled(request): Promise<boolean>`、`AgentRun` に `cancelled: boolean`、`Outcome` に `{ kind: 'cancelled' }` を足す
- `runAgent` は `pollSeconds` ごとに確かめ、`push` の段階に入った直後にもう一度確かめる
- `report` は課題を取得し直し、担当者がエージェント用アカウントでなければコメントだけを付ける

### 4. 作業中に付いたコメントを反映していないことを、報告に書く

- `report` で課題のコメントを取得し、`request.comments` になく、本文があり、エージェント用アカウント以外が書いたものを数える
- 書くのは `pullRequest`、`noChange`、`question` のときだけにする

### 5. 依頼者、依頼された日時、記法を資料で伝える

- `IssueRequest` に `requestedAt: string` と `textFormat: 'markdown' | 'backlog'` を足し、`findNext` が埋める
- `writeMaterials` が `request.md` を書く

### 6. 失敗のコメントを、段階と次にすることにする

- `src/daemon/error-message.ts` に `ExplainedError` を作り、依頼者に見せてよい理由だけをこの型で投げる
- `Outcome` の `failure` に `isExplained: boolean` と `output?: string` を足す
- `commentFor(outcome, textFormat)` は、検証の出力を記法に合うコードブロックに入れる

### 7. コンテナと資料の日時を、常駐マシンのタイムゾーンに合わせる

- `container.ts` がすべてのコンテナに `TZ` を渡す
- `materials.ts` の `localTime(iso)` で、資料の日時を `2026-12-27 07:40:58 GMT+09:00` の形にする

### 8. 90日を過ぎた依頼のログを消す

- `request-log.ts` に `removeOldLogs(directory, now)` を作り、`main.ts` が作業を始める前に呼ぶ
- 日時はファイル名から読み、依頼のログの名前でないファイルは残す

### 9. すべてのテストを動かす

- `npm run typecheck`、`npm test`、`npm run test:docker`、`npm run test:service` が通ることを確かめる
