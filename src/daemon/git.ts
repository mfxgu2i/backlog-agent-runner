import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { ExplainedError } from './error-message.ts';
import { includesSecret } from './secret.ts';

export const RESULT_BRANCH = 'agent-result';

const REQUIRED_VERSION = { major: 2, minor: 32 };
const DEFAULT_TIMEOUTS_MS = { transfer: 10 * 60_000, other: 60_000 };
const STDERR_LIMIT = 100_000;

type RunOptions = { timeoutMs?: number; input?: string };

const LOCAL_BRANCH_PREFIX = 'refs/heads/';
const remoteRef = (branch: string) => `refs/remotes/origin/${branch}`;

const exitedWith = (error: Error, code: number) => (error.cause as { code?: unknown }).code === code;

function killGroup({ pid }: ChildProcess): void {
  try {
    process.kill(-pid!, 'SIGKILL');
  } catch (error) {
    if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

const gitEnvironment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOC_LIMIT: '1g',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND,
  SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
});

export class Git {
  #timeoutsMs: typeof DEFAULT_TIMEOUTS_MS;
  #running = new Set<ChildProcess>();
  #isStopped = false;

  constructor({ timeoutsMs }: { timeoutsMs?: Partial<typeof DEFAULT_TIMEOUTS_MS> } = {}) {
    this.#timeoutsMs = { ...DEFAULT_TIMEOUTS_MS, ...timeoutsMs };
  }

  async version(): Promise<string> {
    return this.#run(['--version']);
  }

  async assertSupported(): Promise<void> {
    const version = await this.version();
    const [major = 0, minor = 0] = (/\d+\.\d+/.exec(version)?.[0] ?? '').split('.').map(Number);
    const required = REQUIRED_VERSION;
    if (major > required.major || (major === required.major && minor >= required.minor)) return;
    throw new Error(`Git ${required.major}.${required.minor} 以降が必要です（現在は ${version}）`);
  }

  async connectWithTerminal(url: string): Promise<void> {
    const child = spawn('git', ['ls-remote', '--', url], {
      env: gitEnvironment(), stdio: ['inherit', 'ignore', 'inherit'],
    });
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(`git ls-remote -- ${url} に失敗しました（${signal ?? `終了コード ${code}`}）`);
  }

  async remoteBranches(url: string): Promise<{ branches: string[]; defaultBranch: string | undefined }> {
    const output = await this.#run(['ls-remote', '--symref', '--', url, 'HEAD', `${LOCAL_BRANCH_PREFIX}*`]);
    const lines = output.split('\n').map((line) => line.split('\t'));
    const nameOf = (ref: string) => ref.slice(LOCAL_BRANCH_PREFIX.length);
    const symbolic = lines.find(([target, ref]) => ref === 'HEAD' && target?.startsWith(`ref: ${LOCAL_BRANCH_PREFIX}`));
    return {
      branches: lines.flatMap(([, ref]) => (ref?.startsWith(LOCAL_BRANCH_PREFIX) ? [nameOf(ref)] : [])),
      defaultBranch: symbolic && nameOf(symbolic[0]!.slice('ref: '.length)),
    };
  }

  async cloneForWork(input: {
    url: string; directory: string; branch: string; baseBranch: string; targetBranch: string;
  }): Promise<{ startCommit: string }> {
    const { url, directory, branch, baseBranch, targetBranch } = input;
    await this.#run(['clone', '--quiet', '--', url, directory], { timeoutMs: this.#timeoutsMs.transfer });
    const found = (await this.#run([
      '-C', directory, 'for-each-ref', '--format=%(refname)', ...[branch, baseBranch, targetBranch].map(remoteRef),
    ])).split('\n');
    for (const name of [baseBranch, targetBranch]) {
      if (!found.includes(remoteRef(name))) {
        throw new ExplainedError([
          `Backlog Git に ${name} ブランチがありません。`,
          '私を管理しているユーザーに、baseBranch と targetBranch の設定を確かめるよう依頼してください。',
        ].join('\n'));
      }
    }
    const continues = found.includes(remoteRef(branch))
      && !(await this.#isAncestor(join(directory, '.git'), remoteRef(branch), remoteRef(baseBranch)));
    const start = remoteRef(continues ? branch : baseBranch);
    await this.#run(['-C', directory, 'switch', '--quiet', '--no-track', '-C', branch, start]);
    return { startCommit: await this.#run(['-C', directory, 'rev-parse', 'HEAD']) };
  }

  async importCommits(input: {
    url: string; bareDirectory: string; bundle: string; branch: string;
    startCommit: string; baseBranch: string; targetBranch: string; llmApiKey: string;
  }): Promise<{ commit: string; hasNewCommits: boolean }> {
    const { url, bareDirectory, bundle, branch, startCommit, baseBranch, targetBranch, llmApiKey } = input;
    const timeoutMs = this.#timeoutsMs.transfer;
    await this.#run(['clone', '--quiet', '--bare', '--', url, bareDirectory], { timeoutMs });
    const bare = `--git-dir=${bareDirectory}`;
    // 束のファイルを fetch に渡すと、中身が「gitdir: パス」のときに、そのパスのリポジトリを読んでしまう
    const unbundled = await this.#run([bare, 'bundle', 'unbundle', bundle, `refs/heads/${branch}`], { timeoutMs });
    const commit = unbundled.replace(/ .*/s, '');
    if (!(await this.#isAncestor(bareDirectory, startCommit, commit))) {
      throw new ExplainedError(
        '既存のコミット履歴が変わってしまったため、変更を反映しませんでした。\n履歴を変えないようコメントで伝えてください。',
      );
    }
    await this.#run([bare, 'update-ref', `refs/heads/${RESULT_BRANCH}`, commit]);

    const unmerged = [commit, '--not', `refs/heads/${baseBranch}`, `refs/heads/${targetBranch}`];
    await this.#assertKeyNotIncluded(bare, [...unmerged, startCommit], llmApiKey);
    const count = await this.#run([bare, 'rev-list', '--count', ...unmerged]);
    return { commit, hasNewCommits: Number(count) > 0 };
  }

  async push(input: { bareDirectory: string; branch: string }): Promise<void> {
    await this.#run([
      `--git-dir=${input.bareDirectory}`, 'push', '--quiet', 'origin',
      `refs/heads/${RESULT_BRANCH}:refs/heads/${input.branch}`,
    ], { timeoutMs: this.#timeoutsMs.transfer });
  }

  stop(): void {
    this.#isStopped = true;
    for (const child of this.#running) killGroup(child);
  }

  async #isAncestor(gitDirectory: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.#run([`--git-dir=${gitDirectory}`, 'merge-base', '--is-ancestor', ancestor, descendant]);
      return true;
    } catch (error) {
      if (!exitedWith(error as Error, 1)) throw error;
      return false;
    }
  }

  async #assertKeyNotIncluded(bare: string, range: string[], llmApiKey: string): Promise<void> {
    const objects = await this.#run([bare, 'rev-list', '--objects', '--no-object-names', ...range]);
    const included = await this.#stream(
      [bare, 'cat-file', '--batch', '--buffer'], (contents) => includesSecret(contents, llmApiKey), { input: objects });
    if (!included) return;
    throw new ExplainedError([
      'コミットに LLM の API キーが含まれていたため、変更を反映しませんでした。',
      'API キーを含めないようコメントで伝えてください。',
      '今回の変更は残っていません。',
    ].join('\n'));
  }

  async #run(args: string[], options?: RunOptions): Promise<string> {
    return (await this.#stream(args, text, options)).trim();
  }

  async #stream<T>(
    args: string[], read: (stdout: Readable) => Promise<T>,
    { timeoutMs = this.#timeoutsMs.other, input }: RunOptions = {},
  ): Promise<T> {
    if (this.#isStopped) throw new Error('終了処理中のため、Git を実行しませんでした');
    const child = spawn('git', args, {
      env: gitEnvironment(),
      detached: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const failure = (reason: string, cause: unknown) => new Error(`git ${args.join(' ')} ${reason}`, { cause });
    if (child.pid === undefined) {
      const [error] = await once(child, 'error') as [Error];
      throw failure(`に失敗しました: ${error.message}`, error);
    }

    this.#running.add(child);
    const stdout = child.stdout!;
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-STDERR_LIMIT)));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    const closed = new Promise<void>((resolve, reject) => {
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        this.#running.delete(child);
        const cause = { code, signal };
        if (timedOut) reject(failure(`が時間切れになりました（${timeoutMs}ミリ秒）: ${stderr}`, cause));
        else if (code !== 0) reject(failure(`に失敗しました: ${stderr || signal || `終了コード ${code}`}`, cause));
        else resolve();
      });
    });
    const reading = read(stdout).finally(() => stdout.destroy());
    const feeding = input === undefined ? undefined : pipeline([input], child.stdin!);
    for (const each of await Promise.allSettled([reading, closed, feeding])) {
      if (each.status === 'rejected') throw each.reason;
    }
    return reading;
  }
}
