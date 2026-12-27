import { appendFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { messageOf } from './error-message.ts';
import { hideSecret, hidingSecret } from './secret.ts';

const NEWLINE = 10;
const TAIL_BYTES = 16 * 1024;
const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_LOG_NAME = /^.+-(\d{8}T\d{9}Z)\.log$/;

export const timestamp = (date: Date) => date.toISOString().replace(/[-:.]/g, '');

export async function removeOldLogs(directory: string, now: Date): Promise<void> {
  const oldest = timestamp(new Date(now.getTime() - RETENTION_DAYS * DAY_MS));
  for (const name of await readdir(directory)) {
    const startedAt = REQUEST_LOG_NAME.exec(name)?.[1];
    if (startedAt !== undefined && startedAt < oldest) await rm(join(directory, name));
  }
}

export class RequestLog {
  #path: string;
  #secret: string;
  #hasFailed = false;

  constructor(path: string, secret: string) {
    this.#path = path;
    this.#secret = secret;
  }

  line(message: string): void {
    this.#append(`${new Date().toISOString()} ${hideSecret(message, this.#secret)}\n`);
  }

  async output(...sources: AsyncIterable<Buffer>[]): Promise<{ tail: string }> {
    let tail = Buffer.alloc(0);
    await Promise.all(sources.map(async (source) => {
      for await (const chunk of hidingSecret(source, this.#secret)) {
        this.#append(chunk);
        tail = Buffer.concat([tail, chunk]).subarray(-TAIL_BYTES);
      }
    }));
    if (tail.length > 0 && tail.at(-1) !== NEWLINE) this.#append('\n');
    return { tail: tail.toString() };
  }

  #append(data: string | Buffer): void {
    try {
      appendFileSync(this.#path, data);
    } catch (error) {
      if (!this.#hasFailed) console.error(`ログに書けません: ${messageOf(error)}`);
      this.#hasFailed = true;
    }
  }
}
