import { z } from 'zod';

export type StartRequest = { tool: 'start'; arguments: Record<string, never> };
export type SubmitRequest = {
  tool: 'submit';
  arguments: { title: string; description: string; report: string; openItems: string[] };
};
export type AskRequest = { tool: 'ask'; arguments: { question: string } };
export type ResultRequest = SubmitRequest | AskRequest;
export type AgentRequest = StartRequest | ResultRequest;
export type AgentResponse = { accepted: boolean; message: string };

const text = z.string().regex(/\S/, '空白以外の文字を含めてください');

const submitShape = {
  title: text.max(200).describe('PR の件名。PR 全体で何を変えたかを1行で書く。開いている PR があれば、今の件名をもとに書く。'),
  description: text.max(10_000).describe([
    'PR の説明。差分を確認するユーザーに向けて、「変更内容」と「確認のしかた」の2つの見出しを付け、それぞれ箇条書きで書く。',
    '続きの作業では、まだマージされていない前の依頼の分も含めて、PR 全体の変更を書く。',
    '開いている PR があれば、この文章で今の説明が置き換わる。今の説明をもとに書き、ユーザーが書き足した内容を残す。',
    '自動検証の結果と関連する課題の行は、末尾に自動で付くので書かない。',
  ].join('')),
  report: text.max(10_000).describe([
    '依頼者への報告。何をどう変えたかを、見出しを付けずに短く書く。変更が必要なかったときは、その理由を書く。',
    'PR を作成したことと PR の URL は自動で付くので書かない。マージやデプロイをしていないことも書かない。',
  ].join('')),
  openItems: z.array(text.max(1000)).max(20).describe([
    '依頼者に確認してほしいこと。頼まれたのに行わなかったことと、確かめられなかったことを、理由と一緒に1つずつ書く。',
    '見出しと箇条書きの記号は自動で付くので書かない。なければ空の配列にする。',
  ].join('')),
};
const askShape = {
  question: text.max(10_000).describe('依頼者への質問。何が分からず、何を決めてほしいのかを書く。'),
};

export const requestSchema: z.ZodType<AgentRequest> = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('start'), arguments: z.strictObject({}) }),
  z.strictObject({ tool: z.literal('submit'), arguments: z.strictObject(submitShape) }),
  z.strictObject({ tool: z.literal('ask'), arguments: z.strictObject(askShape) }),
]);

export const tools: Record<AgentRequest['tool'], { description: string; inputSchema: z.ZodRawShape }> = {
  start: {
    description: '資料とリポジトリを読んで依頼の内容を確認し、進められると判断したら、コードを変える前に1回だけ呼ぶ。課題が「処理中」になり、作業を始めたことが依頼者に伝わる。決められないことがあれば、呼ばずに ask を使う。受け付けられたら作業を続ける。',
    inputSchema: {},
  },
  submit: {
    description: '依頼された作業が終わり、変更をすべてコミットしたあとに、1回だけ呼ぶ。受け付けられたら作業を終える。',
    inputSchema: submitShape,
  },
  ask: {
    description: '依頼に不足や矛盾があるか、技術的に判断がつかず、推測しないと進められないときに呼ぶ。受け付けられたら作業を終える。答えが付くと、新しい依頼としてはじめから作業する。',
    inputSchema: askShape,
  },
};
