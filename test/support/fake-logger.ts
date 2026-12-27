import type { Logger } from '../../src/logger.ts';

export function createFakeLogger(): { logger: Logger; messages: string[] } {
  const messages: string[] = [];
  const add = (_label: string, message: string) => void messages.push(message);
  return {
    messages,
    logger: { info: add, success: add, warn: add, error: add, banner: (caption) => void messages.push(caption) },
  };
}
