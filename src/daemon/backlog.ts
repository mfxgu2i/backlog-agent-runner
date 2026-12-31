import type { ProjectConfig } from './config.ts';
import { hideSecret } from './secret.ts';

export type TextFormat = 'markdown' | 'backlog';
export type User = { id: number; name: string };
export type Issue = {
  id: number; projectId: number; issueKey: string; summary: string; description: string | null;
  status: { id: number; name: string }; assignee: User | null; created: string; createdUser: User | null;
  attachments: { id: number; name: string }[]; updated: string;
};
export type Comment = {
  id: number; content: string | null; created: string; createdUser: User | null;
  changeLog: { field: string; newValue: string | null; originalValue: string | null }[];
};
export type Document = { id: string; projectId: number; title?: string; plain?: string; updated: string };
export type DocumentNode = { id: string; name?: string; children?: DocumentNode[] };
export type PullRequest = {
  number: number; summary: string; description: string; branch: string; base: string;
  status: { id: number; name: string };
};
// 位置を表す4つの項目は、Backlog API のドキュメントに載っていない
export type PullRequestComment = Comment & {
  filePath?: string | null; position?: number | null; oldBlobId?: string | null; newBlobId?: string | null;
};
type Options = { query?: [string, string][]; form?: Record<string, string>; timeoutMs?: number };

const TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const PAGE_SIZE = 100;
const IN_PROGRESS_ISSUE_STATUS = 2;
const CLOSED_ISSUE_STATUS = 4;
const OPEN_PULL_REQUEST_STATUS = 1;
const UNSUPPORTED_CHARACTERS = /[\u{10000}-\u{10ffff}]/gu;

export const isClosed = (issue: Issue) => issue.status.id === CLOSED_ISSUE_STATUS;
export const isRequested = (issue: Issue, ai: User) => issue.assignee?.id === ai.id && !isClosed(issue);
export const isOpen = (pullRequest: PullRequest) => pullRequest.status.id === OPEN_PULL_REQUEST_STATUS;

const repositoryPath = ({ key, repository }: ProjectConfig) => `/api/v2/projects/${key}/git/repositories/${repository}`;
const pullRequestsPath = (project: ProjectConfig) => `${repositoryPath(project)}/pullRequests`;

export class BacklogClient {
  #baseUrl: string;
  #apiKey: string;

  constructor(options: { baseUrl: string; apiKey: string }) {
    this.#baseUrl = options.baseUrl;
    this.#apiKey = options.apiKey;
  }

  getMyself(): Promise<User & { mailAddress: string }> {
    return this.#json('GET', '/api/v2/users/myself');
  }

  getProject(projectIdOrKey: string): Promise<{
    id: number; projectKey: string; textFormattingRule: TextFormat; useDocument: boolean;
  }> {
    return this.#json('GET', `/api/v2/projects/${encodeURIComponent(projectIdOrKey)}`);
  }

  getRepositories(projectKey: string): Promise<{ name: string; sshUrl: string }[]> {
    return this.#json('GET', `/api/v2/projects/${projectKey}/git/repositories`);
  }

  getProjectUsers(projectIdOrKey: string): Promise<User[]> {
    return this.#json('GET', `/api/v2/projects/${projectIdOrKey}/users`);
  }

  async getRepositorySshUrl(project: ProjectConfig): Promise<string> {
    const found = await this.#json<{ sshUrl: string }>('GET', repositoryPath(project));
    return found.sshUrl;
  }

  async findOldestOpenIssue(projectIds: number[], assigneeId: number): Promise<Issue | undefined> {
    const query: [string, string][] = [
      ...projectIds.map((id): [string, string] => ['projectId[]', String(id)]),
      ['assigneeId[]', String(assigneeId)],
      ['sort', 'updated'],
      ['order', 'asc'],
    ];
    for await (const issue of this.#pagedItems<Issue>('/api/v2/issues', query)) {
      if (!isClosed(issue)) return issue;
    }
    return undefined;
  }

  getIssue(issueKey: string): Promise<Issue> {
    return this.#json('GET', `/api/v2/issues/${issueKey}`);
  }

  searchIssues(projectId: number, keyword: string, count: number): Promise<Issue[]> {
    return this.#json('GET', '/api/v2/issues', {
      query: [
        ['projectId[]', String(projectId)], ['keyword', keyword],
        ['sort', 'updated'], ['order', 'desc'], ['count', String(count)],
      ],
    });
  }

  searchDocuments(projectId: number, keyword: string, count: number): Promise<Document[]> {
    return this.#json('GET', '/api/v2/documents', {
      query: [['projectId[]', String(projectId)], ['keyword', keyword], ['offset', '0'], ['count', String(count)]],
    });
  }

  getDocument(id: string): Promise<Document> {
    return this.#json('GET', `/api/v2/documents/${id}`);
  }

  getIssueComments(issueKey: string): Promise<Comment[]> {
    return this.#comments(`/api/v2/issues/${issueKey}/comments`);
  }

  getPullRequestComments(project: ProjectConfig, number: number): Promise<PullRequestComment[]> {
    return this.#comments(`${pullRequestsPath(project)}/${number}/comments`);
  }

  async getActiveDocuments(projectId: number): Promise<DocumentNode[]> {
    const { useDocument } = await this.getProject(String(projectId));
    if (!useDocument) return [];
    const { activeTree } = await this.#json<{ activeTree: { children?: DocumentNode[] } }>(
      'GET', '/api/v2/documents/tree', { query: [['projectIdOrKey', String(projectId)]] });
    return activeTree.children ?? [];
  }

  downloadAttachment(issueKey: string, attachmentId: number): Promise<Uint8Array> {
    return this.#send('GET', `/api/v2/issues/${issueKey}/attachments/${attachmentId}`, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  }

  async commentAndStart(issueKey: string, comment: string): Promise<void> {
    await this.#send('PATCH', `/api/v2/issues/${issueKey}`, {
      form: { comment, statusId: String(IN_PROGRESS_ISSUE_STATUS) },
    });
  }

  async comment(issueKey: string, content: string): Promise<void> {
    await this.#send('POST', `/api/v2/issues/${issueKey}/comments`, { form: { content } });
  }

  async commentAndAssign(issueKey: string, comment: string, assigneeId: number | null): Promise<void> {
    const path = `/api/v2/issues/${issueKey}`;
    const issue = await this.#json<Issue>('PATCH', path, {
      form: { comment, assigneeId: String(assigneeId ?? '') },
    });
    if ((issue.assignee?.id ?? null) !== assigneeId) {
      throw new Error(`PATCH ${path} の応答で、担当者が指定のとおりに変わっていません`);
    }
  }

  async getPullRequests(
    project: ProjectConfig, { issueId, branch }: { issueId: number; branch: string },
  ): Promise<PullRequest[]> {
    const found: PullRequest[] = [];
    const query: [string, string][] = [['issueId[]', String(issueId)]];
    for await (const each of this.#pagedItems<PullRequest>(pullRequestsPath(project), query)) {
      if (each.branch === branch && each.base === project.targetBranch) found.push(each);
    }
    return found.sort((a, b) => a.number - b.number);
  }

  async createPullRequest(project: ProjectConfig, pullRequest: {
    summary: string; description: string; branch: string; issueId: number; assigneeId: number;
  }): Promise<number> {
    const created = await this.#json<{ number: number }>('POST', pullRequestsPath(project), {
      form: {
        ...pullRequest,
        base: project.targetBranch,
        issueId: String(pullRequest.issueId),
        assigneeId: String(pullRequest.assigneeId),
      },
    });
    return created.number;
  }

  async updatePullRequest(
    project: ProjectConfig, number: number, texts: { summary: string; description: string },
  ): Promise<void> {
    await this.#send('PATCH', `${pullRequestsPath(project)}/${number}`, { form: texts });
  }

  pullRequestUrl({ key, repository }: ProjectConfig, number: number): string {
    return `${this.#baseUrl}/git/${key}/${repository}/pullRequests/${number}`;
  }

  async #comments<T extends Comment>(path: string): Promise<T[]> {
    const comments = new Map<number, T>();
    const query: [string, string][] = [['order', 'asc'], ['count', String(PAGE_SIZE)]];
    let minId: [string, string][] = [];
    for (;;) {
      const page = await this.#json<T[]>('GET', path, { query: [...query, ...minId] });
      const added = page.filter((comment) => !comments.has(comment.id));
      if (added.length === 0) return [...comments.values()];
      for (const comment of added) comments.set(comment.id, comment);
      minId = [['minId', String(added.at(-1)?.id)]];
    }
  }

  async *#pagedItems<T>(path: string, query: [string, string][]): AsyncGenerator<T> {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await this.#json<T[]>('GET', path, {
        query: [...query, ['count', String(PAGE_SIZE)], ['offset', String(offset)]],
      });
      yield* page;
      if (page.length < PAGE_SIZE) return;
    }
  }

  async #json<T>(method: string, path: string, options?: Options): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await this.#send(method, path, options))) as T;
  }

  async #send(method: string, path: string, { query = [], form, timeoutMs = TIMEOUT_MS }: Options = {}): Promise<Uint8Array> {
    const url = new URL(this.#baseUrl + path);
    url.search = new URLSearchParams(query).toString();
    let response: Response;
    let body: Uint8Array;
    try {
      response = await fetch(url, {
        method,
        headers: { 'Backlog-API-Key': this.#apiKey },
        body: form && new URLSearchParams(
          Object.entries(form).map(([name, value]) => [name, value.replace(UNSUPPORTED_CHARACTERS, '〓')])),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await response.bytes();
    } catch (error) {
      // 元の例外は API キーを持ちうる。漏れないように、cause には残さない
      const { name, cause } = error as Error & { cause?: NodeJS.ErrnoException };
      throw new Error(`${method} ${path} に失敗しました（${cause?.code ?? name}）`);
    }
    if (!response.ok) {
      const details = hideSecret(new TextDecoder().decode(body), this.#apiKey);
      throw new Error(`${method} ${path} が ${response.status} を返しました: ${details}`);
    }
    return body;
  }
}
