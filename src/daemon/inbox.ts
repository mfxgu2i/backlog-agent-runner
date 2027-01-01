import { constants } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  requestSchema, type AgentRequest, type AgentResponse, type LookupRequest, type ResultRequest,
} from '../shared/exchange.ts';
import { messageOf } from './error-message.ts';
import { replaceFile } from './files.ts';

const REQUEST_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const MAX_BYTES = 256 * 1024;
const MAX_REQUESTS = 200;
const japanese = z.locales.ja().localeError;

export type Lookup = (request: LookupRequest) => Promise<AgentResponse>;
type Handlers = {
  start(): Promise<string | undefined>;
  findProblem(request: ResultRequest): Promise<string | undefined>;
  lookup: Lookup | undefined;
};
type Parsed = { request: AgentRequest } | { problem: string };

export class RequestInbox {
  #directories: { requests: string; responses: string };
  #handlers: Handlers;
  #started = false;
  #seen = new Set<string>();
  #accepted: ResultRequest | undefined;

  constructor(directories: { requests: string; responses: string }, handlers: Handlers) {
    this.#directories = directories;
    this.#handlers = handlers;
  }

  get accepted(): ResultRequest | undefined {
    return this.#accepted;
  }

  async handleNext(): Promise<boolean> {
    const names = await readdir(this.#directories.requests);
    const name = names.find((each) => REQUEST_NAME.test(each) && !this.#seen.has(each));
    if (name === undefined) return false;
    if (this.#seen.size >= MAX_REQUESTS) throw new Error(`要求が${MAX_REQUESTS}件を超えました`);
    this.#seen.add(name);
    await this.#respond(name, await this.#handle(name));
    return true;
  }

  async #handle(name: string): Promise<AgentResponse> {
    const parsed = await readRequest(join(this.#directories.requests, name));
    if ('problem' in parsed) return { accepted: false, message: parsed.problem };
    if (this.#accepted) {
      return { accepted: false, message: 'すでに別の要求を受け付けています。作業を終えてください。' };
    }
    const { request } = parsed;
    if (request.tool === 'search_project' || request.tool === 'read_project') {
      return this.#handlers.lookup
        ? this.#handlers.lookup(request)
        : { accepted: false, message: 'このプロジェクトでは、課題とドキュメントを調べられません。' };
    }
    if (request.tool === 'start') return this.#start();
    if (request.tool === 'submit' && !this.#started) {
      return { accepted: false, message: '着手をまだ伝えていません。先に start を呼んでから、もう一度 submit を呼んでください。' };
    }
    const problem = await this.#handlers.findProblem(request);
    if (problem !== undefined) return { accepted: false, message: problem };
    this.#accepted = request;
    return { accepted: true, message: '受け付けました。作業を終えてください。' };
  }

  async #start(): Promise<AgentResponse> {
    if (!this.#started) {
      const problem = await this.#handlers.start();
      if (problem !== undefined) return { accepted: false, message: problem };
      this.#started = true;
    }
    return { accepted: true, message: '着手を課題に知らせました。作業を進めてください。' };
  }

  #respond(name: string, response: AgentResponse): Promise<void> {
    return replaceFile(join(this.#directories.responses, name), JSON.stringify(response));
  }
}

async function readRequest(path: string): Promise<Parsed> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return { problem: `要求のファイルを開けません（${messageOf(error)}）。通常のファイルを置いて、出し直してください。` };
  }
  try {
    if (!(await file.stat()).isFile()) return { problem: '要求が通常のファイルではありません。出し直してください。' };
    const { buffer, bytesRead } = await file.read(Buffer.alloc(MAX_BYTES + 1));
    if (bytesRead > MAX_BYTES) return { problem: '要求が 256 KiB を超えています。短くして出し直してください。' };
    return parseRequest(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

function parseRequest(body: string): Parsed {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { problem: '要求が JSON ではありません。出し直してください。' };
  }
  const result = requestSchema.safeParse(json, { error: japanese });
  if (result.success) return { request: result.data };
  return { problem: `要求の形が違います。直して出し直してください。\n${z.prettifyError(result.error)}` };
}
