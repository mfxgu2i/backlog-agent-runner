import type { SubmitRequest } from '../shared/exchange.ts';
import type { Outcome, PullRequestChange } from './process-issue.ts';
import type { Verification } from './verify.ts';

const REASON_LIMIT = 5000;

export const START_COMMENT = '作業を始めました。終わったら、この課題のコメントで報告します。';

export const NO_REQUESTER_COMMENT =
  '担当者を戻す相手が分からないので、作業を始めませんでした。プロジェクトのメンバーのアカウントで、担当者を設定し直してください。';

export const INTERRUPTED_COMMENT = [
  '作業か報告の途中で常駐プロセスが止まったので、この依頼を最後まで進められませんでした。',
  'PR ができているか、更新されていることがあります。',
  'もう一度頼むときは、担当者をエージェント用アカウントに戻してください。',
].join('\n');

const CANCELLED_COMMENT = [
  '担当者が変わったか課題が完了したので、作業を止めました。変更は push していません。',
  'もう一度頼むときは、課題を完了以外の状態にして、担当者をエージェント用アカウントに戻してください。',
].join('\n');

export const lateCommentsNotice = (count: number) =>
  `作業を始めたあとに付いたコメント（${count}件）は、今回の作業に反映していません。反映が必要なら、担当者をエージェント用アカウントに戻してください。`;

export const INTERRUPTED_WITHOUT_REQUESTER_COMMENT =
  `${INTERRUPTED_COMMENT}\n\n担当者を戻す相手が分からないので、担当者を外しました。`;

const pullRequestHeadlines: Record<PullRequestChange, string> = {
  created: 'PR を作りました。',
  updated: 'PR を更新しました。',
  unchanged: '今回は新しいコミットがないので、PR は変わっていません。',
};

const verificationLine = (verification: Verification) =>
  verification.kind === 'passed'
    ? `検証に合格しました（${verification.command}）。`
    : 'このプロジェクトには、PR を作る前の自動の検証が設定されていません。';

function shortened(reason: string): string {
  const characters = Array.from(reason);
  if (characters.length <= REASON_LIMIT) return reason;
  return `${characters.slice(0, REASON_LIMIT).join('')}\n（長いので、以降は省きました）`;
}

export function commentFor(outcome: Outcome): string {
  switch (outcome.kind) {
    case 'pullRequest':
      return `${pullRequestHeadlines[outcome.change]}\n${outcome.url}\n\n${outcome.report}`;
    case 'noChange': {
      const headline = outcome.hasClosedPullRequest
        ? '今回は新しいコミットがなく、前の PR は閉じたかマージ済みなので、PR は作っていません。'
        : 'コミットされた変更がなかったので、PR は作っていません。';
      return `${headline}\n\n${outcome.report}`;
    }
    case 'question':
      return `確認したいことがあります。コメントで答えて、担当者をエージェント用アカウントに戻してください。\n\n${outcome.question}`;
    case 'cancelled':
      return CANCELLED_COMMENT;
    case 'interrupted':
      return INTERRUPTED_COMMENT;
    case 'failure': {
      const pushed = outcome.stage === 'PR の作成か更新'
        ? '\n課題用ブランチへの push は済んでいます。PR の状態を確かめてください。'
        : '';
      return `${outcome.stage}で失敗したので、作業を完了できませんでした。${pushed}\n\n${shortened(outcome.reason)}`;
    }
  }
}

export function pullRequestDescription(
  submitted: SubmitRequest['arguments'], verification: Verification, issueKey: string,
): string {
  return [submitted.description, verificationLine(verification), `関連する課題: ${issueKey}`].join('\n\n');
}
