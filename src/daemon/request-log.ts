import { appendFileSync } from 'node:fs';
import { messageOf } from './error-message.ts';
import { hideSecret, hidingSecret } from './secret.ts';

const NEWLINE = 10;
const TAIL_BYTES = 16 * 1024;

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
