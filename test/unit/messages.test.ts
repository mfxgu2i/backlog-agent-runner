import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commentFor, INTERRUPTED_COMMENT, INTERRUPTED_WITHOUT_REQUESTER_COMMENT, lateCommentsNotice, NO_REQUESTER_COMMENT,
  pullRequestDescription, START_COMMENT,
} from '../../src/daemon/messages.ts';

const url = 'https://example.backlog.jp/git/PROJ/website/pullRequests/1';
const pullRequest = { kind: 'pullRequest', url, change: 'created', report: '報告', openItems: [] } as const;
const retry = 'もう一度依頼するときは、担当者を私に戻してください。';
const checkLog = '同じ失敗が続くときは、私を管理しているユーザーにログの確認を依頼してください。';

test('着手したことを伝える', () => {
  assert.equal(START_COMMENT, '作業を始めました。終わったらコメントでお知らせします。');
});

for (const [change, headline] of [
  ['created', 'PR を作成しました。'],
  ['updated', 'PR を更新しました。'],
  ['unchanged', '今回の作業で変更したファイルはありません。'],
] as const) {
  test(`PR が ${change} なら、1行目に「${headline}」と書き、URL と報告を続ける`, () => {
    assert.equal(commentFor({ ...pullRequest, change }, 'markdown'), `${headline}\n${url}\n\n報告`);
  });
}

test('PR がなく、変更もなければ、そのことと報告を伝える', () => {
  assert.equal(
    commentFor({ kind: 'noChange', report: '報告', openItems: [] }, 'markdown'),
    '今回の作業で変更したファイルはありません。\n\n報告',
  );
});

for (const [textFormat, heading] of [
  ['markdown', '## 確認してほしいこと'], ['backlog', '** 確認してほしいこと'],
] as const) {
  test(`確認してほしいことがあれば、${textFormat} の見出しを付けて箇条書きにする`, () => {
    const section = `報告\n\n${heading}\n- 1つ目\n- 2つ目`;
    const openItems = ['1つ目', '2つ目'];
    assert.equal(commentFor({ ...pullRequest, openItems }, textFormat), `PR を作成しました。\n${url}\n\n${section}`);
    assert.equal(
      commentFor({ kind: 'noChange', report: '報告', openItems }, textFormat),
      `今回の作業で変更したファイルはありません。\n\n${section}`,
    );
  });
}

test('質問には、定型の文を付けない', () => {
  assert.equal(commentFor({ kind: 'question', question: '質問' }, 'markdown'), '質問');
});

test('理由を説明できる失敗では、理由と、もう一度依頼する方法を伝える', () => {
  assert.equal(
    commentFor({ kind: 'failure', stage: '作業', reason: '理由', isExplained: true }, 'markdown'),
    `作業を完了できませんでした。\n理由\n\n${retry}`,
  );
});

for (const [stage, sentence] of [
  ['準備', '準備中にエラーが起きました。'],
  ['作業', '作業中にエラーが起きました。'],
  ['取り込み', '変更の取り込み中にエラーが起きました。'],
  ['PR の確認', 'PR の確認中にエラーが起きました。'],
  ['検証', '自動検証中にエラーが起きました。'],
  ['push', 'Backlog Git への送信中にエラーが起きました。'],
  ['PR の作成か更新', '変更は Backlog Git に送信しましたが、PR を作成または更新できませんでした。'],
] as const) {
  test(`${stage}で思わぬエラーが起きたら、内容は出さず、場面とログの確認を伝える`, () => {
    assert.equal(
      commentFor({ kind: 'failure', stage, reason: 'git が 128 で失敗しました: /home/user', isExplained: false }, 'markdown'),
      `作業を完了できませんでした。\n${sentence}\n\n${retry}\n${checkLog}`,
    );
  });
}

for (const [textFormat, block] of [
  ['markdown', '```\n1行目\n2行目\n```'], ['backlog', '{code}\n1行目\n2行目\n{/code}'],
] as const) {
  test(`検証の出力は、${textFormat} のコードブロックに入れる`, () => {
    assert.equal(
      commentFor({ kind: 'failure', stage: '検証', reason: '理由', isExplained: true, output: '1行目\n2行目' }, textFormat),
      `作業を完了できませんでした。\n理由\n\n${block}\n\n${retry}`,
    );
  });
}

test('取り消されて止めたことを伝える', () => {
  assert.equal(
    commentFor({ kind: 'cancelled' }, 'markdown'),
    '担当者が変わったか課題が完了したため、作業を止めました。\n今回の作業内容は反映していません。',
  );
});

test('途中で停止したことを伝える', () => {
  const stopped = '作業を完了できませんでした。\n作業の途中で停止しました。\n変更の一部がすでに反映されていることがあります。';
  assert.equal(INTERRUPTED_COMMENT, `${stopped}\n\n${retry}`);
  assert.equal(commentFor({ kind: 'interrupted' }, 'markdown'), INTERRUPTED_COMMENT);
  assert.equal(INTERRUPTED_WITHOUT_REQUESTER_COMMENT, `${stopped}\n\n依頼者が分からないため、担当者を空にしました。`);
});

test('作業中に付いたコメントを反映していないことを伝える', () => {
  assert.equal(
    lateCommentsNotice(2),
    '作業中に付いたコメント（2件）は、今回の作業に反映していません。反映が必要なら、担当者を私に戻してください。',
  );
});

test('依頼者が分からないことを伝える', () => {
  assert.equal(
    NO_REQUESTER_COMMENT,
    '依頼者が分からないため、作業を始めませんでした。\nプロジェクトのメンバーのアカウントで、担当者を私に設定し直してください。',
  );
});

for (const [name, verification, result] of [
  ['合格した', { kind: 'passed', command: 'npm test' }, '合格'], ['設定がない', { kind: 'skipped' }, 'なし'],
] as const) {
  test(`PR の説明の末尾に、自動検証に${name}ことと、関連する課題を付ける`, () => {
    const submitted = { title: '件名', description: '説明', report: '報告', openItems: [] };
    assert.equal(
      pullRequestDescription(submitted, verification, 'PROJ-1'),
      `説明\n\n自動検証: ${result}\n関連する課題: PROJ-1`,
    );
  });
}
