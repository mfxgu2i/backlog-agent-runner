import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import type { Comment, Document, DocumentNode, Issue, TextFormat, User } from '../../src/daemon/backlog.ts';
import type { PullRequestComment } from '../../src/daemon/pull-requests.ts';
import { AI, issue, pullRequest, type LinkedPullRequest } from './fixtures.ts';

export type RecordedRequest = {
  method: string; path: string; query: Record<string, string>;
  contentType: string | undefined; body: Record<string, string>;
};
type Override = { status: number; body: unknown } | 'hang';
type Target = { method: string; path: RegExp; field?: string };

export class FakeBacklog {
  static readonly API_KEY = 'secret-key';

  issues: Issue[] = [];
  staleList: Issue[] | undefined;
  comments: Comment[] = [];
  pullRequests: LinkedPullRequest[] = [];
  pullRequestComments = new Map<number, PullRequestComment[]>();
  ai: typeof AI | undefined = AI;
  users: User[] = [AI];
  attachments = new Map<number, Uint8Array>();
  projectId = 1;
  textFormattingRule: TextFormat = 'markdown';
  repositories = new Map([['PROJ', ['website']]]);
  sshUrl = 'example@example.git.backlog.jp:/PROJ/website.git';
  useDocument = true;
  documents: Document[] = [];
  activeDocuments: DocumentNode[] | undefined = [];
  trashedDocuments: DocumentNode[] = [];
  minIdIsInclusive = false;
  ignoreAssigneeChange = false;
  requests: RecordedRequest[] = [];
  updates: Record<string, string>[] = [];
  url = '';
  #override: { response: Override; target: Target | undefined } | undefined;
  #server = createServer((request, response) => void this.#handle(request, response));

  static async start(): Promise<FakeBacklog> {
    const backlog = new FakeBacklog();
    backlog.#server.listen(0, '127.0.0.1');
    await once(backlog.#server, 'listening');
    backlog.url = `http://127.0.0.1:${(backlog.#server.address() as AddressInfo).port}`;
    return backlog;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, 'close');
  }

  failNext(status: number, body: unknown = { errors: [{ message: '偽のエラー' }] }, target?: Target): void {
    this.#override = { response: { status, body }, target };
  }

  hangNext(): void {
    this.#override = { response: 'hang', target: undefined };
  }

  lastQuery(pathSuffix: string): Record<string, string> | undefined {
    return this.requests.findLast((request) => request.path.endsWith(pathSuffix))?.query;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '', this.url);
    const query = Object.fromEntries(url.searchParams);
    const body = Object.fromEntries(new URLSearchParams(await text(request)));
    const method = request.method ?? '';
    this.requests.push({ method, path: url.pathname, query, body, contentType: request.headers['content-type'] });

    let override: Override | undefined;
    const target = this.#override?.target;
    if (!target || (target.method === method && target.path.test(url.pathname) && (!target.field || target.field in body))) {
      override = this.#override?.response;
      this.#override = undefined;
    }
    if (override === 'hang') return;
    if (override) return send(response, override.status, override.body);
    if (request.headers['backlog-api-key'] !== FakeBacklog.API_KEY) return send(response, 401, { errors: [{ message: '認証できません' }] });
    if (/[\u{10000}-\u{10ffff}]/u.test(Object.values(body).join(''))) {
      return send(response, 400, { errors: [{ message: 'Incorrect String' }] });
    }
    this.#route(`${method} ${url.pathname.replace('/api/v2', '')}`, url.searchParams, body, response);
  }

  #route(route: string, params: URLSearchParams, body: Record<string, string>, response: ServerResponse): void {
    const page = <T>(items: T[]) => {
      const offset = Number(params.get('offset') ?? 0);
      return items.slice(offset, offset + Number(params.get('count') ?? 20));
    };
    let match: RegExpExecArray | null;

    if (route === 'GET /users/myself') {
      return this.ai ? send(response, 200, this.ai) : send(response, 404, { errors: [{ message: 'ユーザーがいません' }] });
    }
    if ((match = /^GET \/projects\/([^/]+)$/.exec(route))) {
      const projectKey = match[1] === String(this.projectId) ? 'PROJ' : match[1]!;
      if (!this.repositories.has(projectKey)) {
        return send(response, 404, { errors: [{ message: 'プロジェクトがありません' }] });
      }
      const { projectId: id, textFormattingRule, useDocument } = this;
      return send(response, 200, { id, projectKey, textFormattingRule, useDocument });
    }
    if ((match = /^GET \/projects\/([^/]+)\/git\/repositories$/.exec(route))) {
      return send(response, 200, this.repositories.get(match[1]!)!.map((name) => ({ name, sshUrl: this.sshUrl })));
    }
    if (/^GET \/projects\/[^/]+\/users$/.test(route)) return send(response, 200, this.users);
    if (/^GET \/projects\/[^/]+\/git\/repositories\/[^/]+$/.test(route)) {
      return send(response, 200, { sshUrl: this.sshUrl });
    }
    if (route === 'GET /documents/tree') {
      if (!this.useDocument) return send(response, 404, { errors: [{ message: 'ActiveRoot node not found.' }] });
      return send(response, 200, {
        projectId: params.get('projectIdOrKey'),
        activeTree: { id: 'Active', children: this.activeDocuments },
        trashTree: { id: 'Trash', children: this.trashedDocuments },
      });
    }
    const projectIds = params.getAll('projectId[]').map(Number);
    const keyword = params.get('keyword');
    if (route === 'GET /documents') {
      return send(response, 200, page(this.documents.filter((each) =>
        projectIds.includes(each.projectId) && `${each.title}\n${each.plain}`.includes(keyword ?? ''))));
    }
    if ((match = /^GET \/documents\/([^/]+)$/.exec(route))) {
      const found = this.documents.find((each) => each.id === match?.[1]);
      return found ? send(response, 200, found) : send(response, 404, { errors: [{ message: 'ドキュメントがありません' }] });
    }
    if (route === 'GET /issues' && keyword !== null) {
      return send(response, 200, page(this.issues.filter((each) =>
        projectIds.includes(each.projectId) && `${each.summary}\n${each.description}`.includes(keyword))));
    }
    if (route === 'GET /issues') {
      const assigneeIds = params.getAll('assigneeId[]').map(Number);
      return send(response, 200, page((this.staleList ?? this.issues).filter((each) =>
        projectIds.includes(each.projectId) && each.assignee !== null && assigneeIds.includes(each.assignee.id))));
    }
    if ((match = /^GET \/issues\/([^/]+)$/.exec(route))) {
      const found = this.issues.find((each) => each.issueKey === match?.[1]);
      return found ? send(response, 200, found) : send(response, 404, { errors: [{ message: '課題がありません' }] });
    }
    if ((match = /^PATCH \/issues\/([^/]+)$/.exec(route))) {
      const target = this.issues.find((each) => each.issueKey === match?.[1]);
      if (!target) return send(response, 404, { errors: [{ message: '課題がありません' }] });
      this.updates.push(body);
      if (body.statusId !== undefined) target.status = { id: Number(body.statusId), name: '処理中' };
      if (!this.ignoreAssigneeChange && body.assigneeId !== undefined) {
        const id = Number(body.assigneeId);
        target.assignee = body.assigneeId === ''
          ? null
          : (this.users.find((user) => user.id === id) ?? { id, name: `user-${id}` });
      }
      return send(response, 200, target);
    }
    if ((match = /^POST \/issues\/([^/]+)\/comments$/.exec(route))) {
      if (!this.issues.some((each) => each.issueKey === match?.[1])) {
        return send(response, 404, { errors: [{ message: '課題がありません' }] });
      }
      this.updates.push({ comment: body.content! });
      return send(response, 201, {});
    }
    const commentsPage = <T extends Comment>(comments: T[]) => {
      const minId = Number(params.get('minId') ?? 0);
      const direction = params.get('order') === 'asc' ? 1 : -1;
      return page(comments
        .filter((each) => (this.minIdIsInclusive ? each.id >= minId : each.id > minId))
        .toSorted((a, b) => (a.id - b.id) * direction));
    };
    if (/^GET \/issues\/[^/]+\/comments$/.test(route)) return send(response, 200, commentsPage(this.comments));
    if ((match = /^GET \/projects\/[^/]+\/git\/repositories\/[^/]+\/pullRequests\/(\d+)\/comments$/.exec(route))) {
      return send(response, 200, commentsPage(this.pullRequestComments.get(Number(match[1])) ?? []));
    }
    if ((match = /^PATCH \/projects\/[^/]+\/git\/repositories\/[^/]+\/pullRequests\/(\d+)$/.exec(route))) {
      const number = Number(match[1]);
      const target = this.pullRequests.find((each) => each.number === number);
      if (!target) return send(response, 404, { errors: [{ message: 'PR がありません' }] });
      return send(response, 200, Object.assign(target, body));
    }
    if ((match = /^GET \/issues\/[^/]+\/attachments\/(\d+)$/.exec(route))) {
      const content = this.attachments.get(Number(match[1]));
      if (!content) return send(response, 404, { errors: [{ message: '添付ファイルがありません' }] });
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(content);
      return;
    }
    if (/^GET \/projects\/[^/]+\/git\/repositories\/[^/]+\/pullRequests$/.test(route)) {
      const issueIds = params.getAll('issueId[]').map(Number);
      return send(response, 200, page(this.pullRequests.filter((each) =>
        issueIds.length === 0 || (each.issue !== null && issueIds.includes(each.issue.id)))));
    }
    if (/^POST \/projects\/[^/]+\/git\/repositories\/[^/]+\/pullRequests$/.test(route)) {
      const number = Math.max(0, ...this.pullRequests.map((each) => each.number)) + 1;
      const { branch, base, summary, description } = body;
      const created = pullRequest({ number, branch, base, summary, description, issue: { id: Number(body.issueId) } });
      this.pullRequests.push(created);
      return send(response, 201, created);
    }
    send(response, 404, { errors: [{ message: 'API がありません' }] });
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(typeof body === 'string' ? body : JSON.stringify(body));
}
