import type { AgentResponse } from '../shared/exchange.ts';
import type { BacklogClient } from './backlog.ts';
import { documentIdsOf, UNTITLED } from './documents.ts';
import { messageOf } from './error-message.ts';
import type { Lookup } from './inbox.ts';
import { commentTexts, localTime } from './materials.ts';
import type { RequestLog } from './request-log.ts';

const MAX_LOOKUPS = 100;
const MAX_RESULTS = 20;
const EXCERPT_LENGTH = 200;
const EXCERPT_LEAD = 50;
const PAGE_LENGTH = 10_000;

const found = (message: string): AgentResponse => ({ accepted: true, message });
const refused = (message: string): AgentResponse => ({ accepted: false, message });
const outsideProject = refused('このプロジェクトの課題やドキュメントではないので、読めません。');

function excerptOf(text: string, keyword: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const words = keyword.split(/\s+/).filter((word) => word && word !== 'OR');
  const index = line.search(new RegExp(words.map(RegExp.escape).join('|'), 'iu'));
  const start = Math.max(0, [...line.slice(0, Math.max(0, index))].length - EXCERPT_LEAD);
  return [...line].slice(start, start + EXCERPT_LENGTH).join('');
}

const resultItem = (heading: string, excerpt: string) => `- ${heading}\n${excerpt && `  ${excerpt}\n`}`;

function resultSection(name: string, items: string[], { hasMore }: { hasMore: boolean }): string {
  return [
    `## ${name}（${items.length}件）\n`,
    ...(hasMore ? [`${MAX_RESULTS}件まで表示しています。ほかにもありうるので、語を足して探し直してください。\n`] : []),
    ...(items.length > 0 ? [items.join('')] : []),
  ].join('\n');
}

function pageOf(text: string, start: number): string {
  const characters = [...text];
  const end = start + PAGE_LENGTH;
  if (start >= characters.length) return 'これより後ろに続きはありません。';
  const page = characters.slice(start, end).join('');
  return end < characters.length ? `${page}\n\n（続きがあります。start に ${end} を渡すと、続きを読めます）\n` : page;
}

const articleOf = (...parts: (string | null | undefined)[]) => `${parts.filter(Boolean).join('\n\n')}\n`;

export function createLookup({ client, projectId, log }: {
  client: BacklogClient; projectId: number; log: RequestLog;
}): Lookup {
  async function search(keyword: string): Promise<AgentResponse> {
    const issues = await client.searchIssues(projectId, keyword, MAX_RESULTS);
    const documents = await client.searchDocuments(projectId, keyword, MAX_RESULTS);
    const activeIds = new Set(documentIdsOf(await client.getActiveDocuments(projectId)));

    const issueItems = issues.map(({ issueKey, summary, status, updated, description }) =>
      resultItem(`${issueKey} ${summary}（${status.name}、${localTime(updated)} 更新）`, excerptOf(description ?? '', keyword)));
    const documentItems = documents.filter(({ id }) => activeIds.has(id)).map(({ id, title, updated, plain }) =>
      resultItem(`${id} ${title || UNTITLED}（${localTime(updated)} 更新）`, excerptOf(plain ?? '', keyword)));
    return found([
      resultSection('課題', issueItems, { hasMore: issues.length === MAX_RESULTS }),
      resultSection('ドキュメント', documentItems, { hasMore: documents.length === MAX_RESULTS }),
    ].join('\n'));
  }

  async function readIssue(issueKey: string, start: number): Promise<AgentResponse> {
    const issue = await client.getIssue(issueKey);
    if (issue.projectId !== projectId) return outsideProject;
    const comments = commentTexts(await client.getIssueComments(issueKey));
    const article = [
      articleOf(
        `# ${issue.issueKey} ${issue.summary}`, `状態: ${issue.status.name}\n更新: ${localTime(issue.updated)}`, issue.description),
      ...comments,
    ].join('\n');
    return found(pageOf(article, start));
  }

  async function readDocument(id: string, start: number): Promise<AgentResponse> {
    const document = await client.getDocument(id);
    if (document.projectId !== projectId) return outsideProject;
    if (!documentIdsOf(await client.getActiveDocuments(projectId)).includes(id)) {
      return refused('ゴミ箱にあるドキュメントなので、読めません。');
    }
    const article = articleOf(`# ${document.title || UNTITLED}`, `更新: ${localTime(document.updated)}`, document.plain);
    return found(pageOf(article, start));
  }

  const read = (id: string, start: number) => (id.includes('-') ? readIssue(id, start) : readDocument(id, start));

  let count = 0;
  return async (request) => {
    if (count >= MAX_LOOKUPS) {
      return refused(`調べられる回数の上限（${MAX_LOOKUPS}回）に達しました。分かったことで作業を進めてください。`);
    }
    count += 1;
    try {
      return request.tool === 'search_project'
        ? await search(request.arguments.keyword)
        : await read(request.arguments.id, request.arguments.start);
    } catch (error) {
      const message = `調べられませんでした: ${messageOf(error)}`;
      log.line(message);
      return refused(message);
    }
  };
}
