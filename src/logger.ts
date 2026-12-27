import { styleText } from 'node:util';
import { packageVersion } from './package-root.ts';

const FRAME_WIDTH = 38;
const MOVE_TO_RIGHT_EDGE = `\x1b[${FRAME_WIDTH + 4}G`;

type Format = Parameters<typeof styleText>[0];

const PRINT = { stdout: 'log', stderr: 'error' } as const;

export type Logger = {
  info(label: string, message: string): void;
  success(label: string, message: string): void;
  warn(label: string, message: string): void;
  error(label: string, message: string): void;
  banner(caption: string): void;
};

export function createLogger(output: keyof typeof PRINT): Logger {
  const stream = process[output];
  const print = (text: string) => console[PRINT[output]](text);
  const paint = (format: Format, text: string) => styleText(format, text, { stream });

  function write(symbol: string, color: Format, label: string, message: string): void {
    const now = new Date();
    const time = stream.isTTY ? now.toTimeString().slice(0, 8) : now.toISOString();
    print(`${paint('dim', time)} ${paint(color, symbol)} ${paint(color, label)} ${message}`);
  }

  return {
    info: (label, message) => write('$', 'cyan', label, message),
    success: (label, message) => write('+', 'green', label, message),
    warn: (label, message) => write('⚠', 'yellow', label, message),
    error: (label, message) => write('-', 'red', label, message),
    banner(caption) {
      if (!stream.isTTY) return write('$', 'cyan', 'version', `BACKLOG-AGENT-RUNNER v${packageVersion} ${caption}`);
      const green = stream.hasColors?.(2 ** 24) ? '#42ce9f' : 'green';
      const line = '─'.repeat(FRAME_WIDTH);
      const edge = paint(green, '│');
      const row = (text: string) => `  ${edge}  ${text}${MOVE_TO_RIGHT_EDGE}${edge}`;
      print([
        '',
        `  ${paint(green, `╭${line}╮`)}`,
        row(`${paint([green, 'bold'], 'BACKLOG-AGENT-RUNNER')} ${paint('dim', `v${packageVersion}`)}`),
        row(paint('dim', caption)),
        `  ${paint(green, `╰${line}╯`)}`,
        '',
      ].join('\n'));
    },
  };
}

export const logger = createLogger('stderr');
