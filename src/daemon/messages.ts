import type { SubmitRequest } from '../shared/exchange.ts';
import type { TextFormat } from './backlog.ts';
import type { AgentReport, Outcome, PullRequestChange, Stage } from './process-issue.ts';
import type { Verification } from './verify.ts';

const RETRY_ADVICE = 'もう一度依頼するときは、担当者を私に戻してください。';
const CHECK_LOG_ADVICE = '同じ失敗が続くときは、私を管理しているユーザーにログの確認を依頼してください。';
const FAILURE_HEADLINE = '作業を完了できませんでした。';
const NO_CHANGE_HEADLINE = '今回の作業で変更したファイルはありません。';
const INTERRUPTION = [
  FAILURE_HEADLINE, '作業の途中で停止しました。', '変更の一部がすでに反映されていることがあります。',
].join('\n');

export const START_COMMENT = '作業を始めました。終わったらコメントでお知らせします。';

export const NO_REQUESTER_COMMENT =
  '依頼者が分からないため、作業を始めませんでした。\nプロジェクトのメンバーのアカウントで、担当者を私に設定し直してください。';

export const INTERRUPTED_COMMENT = `${INTERRUPTION}\n\n${RETRY_ADVICE}`;

export const INTERRUPTED_WITHOUT_REQUESTER_COMMENT = `${INTERRUPTION}\n\n依頼者が分からないため、担当者を空にしました。`;

const CANCELLED_COMMENT =
  '担当者が変わったか課題が完了したため、作業を止めました。\n今回の作業内容は反映していません。';

export const lateCommentsNotice = (count: number) =>
  `作業中に付いたコメント（${count}件）は、今回の作業に反映していません。反映が必要なら、担当者を私に戻してください。`;

const pullRequestHeadlines: Record<PullRequestChange, string> = {
  created: 'PR を作成しました。',
  updated: 'PR を更新しました。',
  unchanged: NO_CHANGE_HEADLINE,
};

const unexpectedErrors: Record<Stage, string> = {
  準備: '準備中にエラーが起きました。',
  作業: '作業中にエラーが起きました。',
  取り込み: '変更の取り込み中にエラーが起きました。',
  'PR の確認': 'PR の確認中にエラーが起きました。',
  検証: '自動検証中にエラーが起きました。',
  push: 'Backlog Git への送信中にエラーが起きました。',
  'PR の作成か更新': '変更は Backlog Git に送信しましたが、PR を作成または更新できませんでした。',
};

const heading = (text: string, textFormat: TextFormat) => `${textFormat === 'markdown' ? '##' : '**'} ${text}`;

const codeBlock = (text: string, textFormat: TextFormat) =>
  textFormat === 'markdown' ? `\`\`\`\n${text}\n\`\`\`` : `{code}\n${text}\n{/code}`;

function reportText({ report, openItems }: AgentReport, textFormat: TextFormat): string {
  if (openItems.length === 0) return report;
  return `${report}\n\n${[heading('確認してほしいこと', textFormat), ...openItems.map((item) => `- ${item}`)].join('\n')}`;
}

export function commentFor(outcome: Outcome, textFormat: TextFormat): string {
  switch (outcome.kind) {
    case 'pullRequest':
      return `${pullRequestHeadlines[outcome.change]}\n${outcome.url}\n\n${reportText(outcome, textFormat)}`;
    case 'noChange':
      return `${NO_CHANGE_HEADLINE}\n\n${reportText(outcome, textFormat)}`;
    case 'question':
      return outcome.question;
    case 'cancelled':
      return CANCELLED_COMMENT;
    case 'interrupted':
      return INTERRUPTED_COMMENT;
    case 'failure':
      return [
        `${FAILURE_HEADLINE}\n${outcome.isExplained ? outcome.reason : unexpectedErrors[outcome.stage]}`,
        ...(outcome.output === undefined ? [] : [codeBlock(outcome.output, textFormat)]),
        outcome.isExplained ? RETRY_ADVICE : `${RETRY_ADVICE}\n${CHECK_LOG_ADVICE}`,
      ].join('\n\n');
  }
}

export function pullRequestDescription(
  submitted: SubmitRequest['arguments'], verification: Verification, issueKey: string,
): string {
  const result = verification.kind === 'passed' ? '合格' : 'なし';
  return `${submitted.description}\n\n自動検証: ${result}\n関連する課題: ${issueKey}`;
}
