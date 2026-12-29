import type { Comment, Document, Issue, PullRequest, User } from '../../src/daemon/backlog.ts';
import type { ProjectConfig } from '../../src/daemon/config.ts';
import type { IssueRequest } from '../../src/daemon/process-issue.ts';
import type { PullRequestComment } from '../../src/daemon/pull-requests.ts';

export const AI: User & { mailAddress: string } = { id: 10, name: 'AI', mailAddress: 'ai@example.com' };

export const requester: User = { id: 20, name: '依頼者' };

export const project: ProjectConfig = {
  key: 'PROJ', repository: 'website', baseBranch: 'main', targetBranch: 'staging', verify: 'none',
  projectSearch: true, allowedHosts: [],
};

let lastId = 0;
const nextId = () => (lastId += 1);

export function issue(overrides: Partial<Issue> = {}): Issue {
  const id = nextId();
  return {
    id, projectId: 1, issueKey: `PROJ-${id}`, summary: '件名', description: '本文',
    status: { id: 1, name: '未対応' }, assignee: AI, created: '2025-12-31T00:00:00Z', createdUser: null, attachments: [],
    updated: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export function document(overrides: Partial<Document> = {}): Document {
  return {
    id: nextId().toString(16).padStart(32, '0'), projectId: 1, title: '題名', plain: '本文',
    updated: '2026-01-01T00:00:00Z', ...overrides,
  };
}

export function comment(overrides: Partial<Comment> = {}): Comment {
  return { id: nextId(), content: 'コメント', created: '2026-01-01T00:00:00Z', createdUser: null, changeLog: [], ...overrides };
}

export function issueRequest(overrides: Partial<IssueRequest> = {}): IssueRequest {
  return {
    issue: issue(), comments: [], project, requester, requestedAt: '2026-01-01T00:00:00Z', textFormat: 'markdown', ...overrides,
  };
}

export function pullRequestComment(overrides: Partial<PullRequestComment> = {}): PullRequestComment {
  return { ...comment(), oldBlobId: null, newBlobId: null, filePath: null, position: null, ...overrides };
}

export type LinkedPullRequest = PullRequest & { issue: { id: number } | null };

export function pullRequest(overrides: Partial<LinkedPullRequest> = {}): LinkedPullRequest {
  return {
    number: nextId(), summary: 'PR の件名', description: 'PR の説明', branch: 'feature/PROJ-1', base: 'staging',
    status: { id: 1, name: 'Open' }, issue: { id: 1 }, ...overrides,
  };
}
