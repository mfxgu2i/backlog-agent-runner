import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentFor, NO_REQUESTER_COMMENT, pullRequestDescription } from '../../src/daemon/messages.ts';

const url = 'https://example.backlog.jp/git/PROJ/website/pullRequests/1';
const passed = { kind: 'passed', command: 'npm test' } as const;
const pullRequest = { kind: 'pullRequest', url, change: 'created', report: '報告', verification: passed } as const;

test('PR を作ったことを伝える', () => {
  assert.equal(commentFor(pullRequest), `PR を作りました。\n${url}\n\n報告\n\n検証に合格しました（npm test）。`);
});

test('開いている PR を更新したことを伝える', () => {
  assert.equal(
    commentFor({ ...pullRequest, change: 'updated' }),
    `PR を更新しました。\n${url}\n\n報告\n\n検証に合格しました（npm test）。`,
  );
});

test('新しいコミットがなく、開いている PR が変わっていないことを伝える', () => {
  assert.equal(
    commentFor({ ...pullRequest, change: 'unchanged' }),
    `今回は新しいコミットがないので、PR は変わっていません。\n${url}\n\n報告\n\n検証に合格しました（npm test）。`,
  );
});

test('検証していないことを伝える', () => {
  assert.equal(
    commentFor({ ...pullRequest, verification: { kind: 'skipped' } }),
    `PR を作りました。\n${url}\n\n報告\n\nこのプロジェクトには検証の設定がないので、検証していません。`,
  );
});

test('変更なし、質問、失敗を伝える', () => {
  assert.equal(
    commentFor({ kind: 'noChange', hasClosedPullRequest: false, report: '報告' }),
    'コミットされた変更がなかったので、PR は作っていません。\n\n報告',
  );
  assert.equal(
    commentFor({ kind: 'noChange', hasClosedPullRequest: true, report: '報告' }),
    '今回は新しいコミットがなく、前の PR は閉じたかマージ済みなので、PR は作っていません。\n\n報告',
  );
  assert.equal(
    commentFor({ kind: 'question', question: '質問' }),
    '確認したいことがあります。コメントで答えて、担当者をエージェント用アカウントに戻してください。\n\n質問',
  );
  assert.equal(
    commentFor({ kind: 'failure', stage: 'push', reason: '原因' }),
    'pushで失敗したので、作業を完了できませんでした。\n\n原因',
  );
});

test('PR の作成か更新で失敗したら、push が済んでいることを伝える', () => {
  assert.equal(
    commentFor({ kind: 'failure', stage: 'PR の作成か更新', reason: '原因' }),
    'PR の作成か更新で失敗したので、作業を完了できませんでした。\n課題用ブランチへの push は済んでいます。PR の状態を確かめてください。\n\n原因',
  );
});

test('失敗の理由は先頭の5,000文字までにして、省いたことを書く', () => {
  const head = '検証で失敗したので、作業を完了できませんでした。\n\n';
  const comment = (reason: string) => commentFor({ kind: 'failure', stage: '検証', reason });
  assert.equal(comment('𠮷'.repeat(5000)), head + '𠮷'.repeat(5000));
  assert.equal(comment('𠮷'.repeat(5001)), `${head}${'𠮷'.repeat(5000)}\n（長いので、以降は省きました）`);
});

test('PR の説明文は、説明、検証の行、課題を空行で区切って並べる', () => {
  const submitted = { title: '件名', description: '説明', report: '報告' };
  assert.equal(
    pullRequestDescription(submitted, passed, 'PROJ-1'),
    '説明\n\n検証に合格しました（npm test）。\n\n関連する課題: PROJ-1',
  );
  assert.equal(
    pullRequestDescription(submitted, { kind: 'skipped' }, 'PROJ-1'),
    '説明\n\nこのプロジェクトには検証の設定がないので、検証していません。\n\n関連する課題: PROJ-1',
  );
});

test('依頼者が分からないことを伝える', () => {
  assert.equal(
    NO_REQUESTER_COMMENT,
    '担当者を戻す相手が分からないので、作業を始めませんでした。プロジェクトのメンバーのアカウントで、担当者を設定し直してください。',
  );
});
