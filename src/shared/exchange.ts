import { z } from 'zod';

export const USAGE_LIMIT_EXIT_CODE = 10;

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
    'PR を作成したことと PR の URL は自動で付くので書かない。ビルドや検査などの確認に成功したことと、マージやデプロイをしていないことも書かない。',
  ].join('')),
  openItems: z.array(text.max(1000)).max(20).describe([
    '依頼者に確認してほしいこと。頼まれたのに行わなかったことと、確かめられなかったことは、report ではなくここに、理由と一緒に1つずつ書く。',
    '見出しと箇条書きの記号は自動で付くので書かない。なければ空の配列にする。',
  ].join('')),
};
const askShape = {
  question: text.max(10_000).describe('依頼者への質問。何が分からず、何を決めてほしいのかを書く。'),
};

const searchShape = {
  keyword: text.max(200).describe('探す語。200文字まで。'),
};
const readShape = {
  id: z.string()
    .regex(/^([A-Z][A-Z0-9_]*-\d+|[0-9a-f]{32})$/, '課題キーか、ドキュメントの ID を指定してください')
    .describe('課題キーか、ドキュメントの ID。'),
  start: z.int().min(0).default(0).describe('読み始める位置。続きを読むときに、前の結果にある値を渡す。'),
};

export const requestSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('start'), arguments: z.strictObject({}) }),
  z.strictObject({ tool: z.literal('submit'), arguments: z.strictObject(submitShape) }),
  z.strictObject({ tool: z.literal('ask'), arguments: z.strictObject(askShape) }),
  z.strictObject({ tool: z.literal('search_project'), arguments: z.strictObject(searchShape) }),
  z.strictObject({ tool: z.literal('read_project'), arguments: z.strictObject(readShape) }),
]);

export type AgentRequest = z.infer<typeof requestSchema>;
export type SubmitRequest = Extract<AgentRequest, { tool: 'submit' }>;
export type LookupRequest = Extract<AgentRequest, { tool: 'search_project' | 'read_project' }>;
export type ResultRequest = Exclude<AgentRequest, { tool: 'start' } | LookupRequest>;
export type AgentResponse = { accepted: boolean; message: string };
type Tools<T extends AgentRequest> = Record<T['tool'], { description: string; inputSchema: z.ZodRawShape }>;

export const baseTools: Tools<Exclude<AgentRequest, LookupRequest>> = {
  start: {
    description: '作業を始めることを伝える。課題が「処理中」になり、作業を始めたことが依頼者に伝わる。',
    inputSchema: {},
  },
  submit: {
    description: '依頼された作業が終わったことを報告する。',
    inputSchema: submitShape,
  },
  ask: {
    description: '依頼者に質問する。答えが付くと、新しい依頼としてはじめから作業する。',
    inputSchema: askShape,
  },
};

export const lookupTools: Tools<LookupRequest> = {
  search_project: {
    description: '同じプロジェクトの課題とそのコメント、ドキュメントを、語で探す。依頼と手元の資料では情報が足りないときに使う。空白で区切るとすべての語を含むもの、大文字の OR を挟むとどれかを含むものを探す。類義語では見つからない。',
    inputSchema: searchShape,
  },
  read_project: {
    description: '同じプロジェクトの課題の本文とコメント、またはドキュメントの本文を読む。',
    inputSchema: readShape,
  },
};
