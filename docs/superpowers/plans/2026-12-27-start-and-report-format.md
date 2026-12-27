# 着手の伝え方と報告の文面をそろえる実装計画

> エージェントで実装するときは、superpowers:executing-plans のスキルを使い、タスクごとに進める。

## 目標

エージェントが内容を確認してから着手を伝え、依頼者が読みやすい決まった形で結果を受け取れるようにする。

## 作り方

着手の知らせを、常駐プロセスの準備の段階から、エージェントが呼ぶ `start` に移す。
定型の文は `src/daemon/messages.ts` に集め、エージェントには中身だけを書かせる。
テストを先に書き、失敗を確かめてから実装する。

## 設計書

[依頼の検知から PR の作成までを通す最小構成の設計](../specs/2026-12-24-minimal-request-to-pr-design.md)。

## 全体の制約

- npm の依存パッケージを増やさない
- 頼まれていない分岐や再試行を足さず、エラーを握りつぶさない
- Backlog への書き込みは常駐プロセスだけが行う
- API キーを、ログ、課題、PR に出さない

## 見落としやすい入力

| 入力 | 期待する動き | 確かめるタスク |
|---|---|---|
| 引数を付けない `start` の呼び出し | 受け付ける | 1 |
| 2回目の `start` | コメントを増やさずに受け付ける | 1 |
| 確認しているあいだに完了になった課題での `start` | 「処理中」に戻さず、コンテナを止める | 1 |
| 着手を伝えない `submit` | 理由を返して断り、`start` のあとなら受け付ける | 1 |
| 空の「確認してほしいこと」 | 見出しごと出さない | 2 |

## タスク

### 1. 内容を確認してから着手を伝えさせる

- `src/shared/exchange.ts` に引数のない `start` を足し、`submit` と `ask` を `ResultRequest` とする
- `RequestInbox` の2つ目の引数を `{ start(): Promise<string | undefined>; findProblem(request: ResultRequest): Promise<string | undefined> }` に変える。どちらも、返した文字列を断る理由とする
- `Steps` から `announceStart` をなくし、`runAgent` の `start` が、取り消されていないことを確かめてから `commentAndStart` を呼ぶ
- `inbox.test.ts`、`mcp-server.test.ts`、`steps.test.ts`、`process-issue.test.ts`、`flow.test.ts`、`image.test.ts` で確かめる

### 2. コメントと PR の説明を、決めた文面にする

- `submit` の引数に `openItems: string[]` を足し、`commentFor` が記法に合う見出しと箇条書きにする
- `Outcome` の `noChange` から `hasClosedPullRequest` をなくす
- 思わぬエラーの文は、`Stage` ごとの場面の名前から作る
- `messages.test.ts` で、すべての文面を設計書と照らして確かめる

### 3. ベースイメージに `yomiyasu` を入れ、共通ルールを直す

- 1.0.8 の `SKILL.md`、`references/`、`LICENSE` を `images/base/skills/yomiyasu/` に置き、イメージの `/home/agent/.claude/skills/` に写す
- 共通ルールに、着手の伝え方、「私」と書くこと、`yomiyasu` の使い方を足す
- `image.test.ts` で、登録のないユーザー番号でもスキルが読み込まれることを確かめる

### 4. すべてのテストを動かす

- `npm run typecheck`、`npm test`、`npm run test:docker`、`npm run test:service` がすべて通ることを確かめる
