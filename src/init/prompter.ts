import { clearScreenDown, createInterface, cursorTo, moveCursor, type Key } from 'node:readline';
import { Writable, type Readable } from 'node:stream';
import { styleText } from 'node:util';

export type Prompter = {
  ask(question: string, defaultAnswer?: string): Promise<string>;
  secret(question: string): Promise<string>;
  choose(question: string, options: string[]): Promise<number>;
};

const MAX_VISIBLE_OPTIONS = 10;

export class PromptClosedError extends Error {}

const discardingOutput = () => new Writable({ write: (_chunk, _encoding, done) => done() });

export function terminalPrompter(input: Readable, output: Writable): Prompter {
  const say = (message: string) => void output.write(`${message}\n`);
  const paint = (format: 'green' | 'dim', text: string) => styleText(format, text, { stream: output });
  const mark = paint('green', '?');

  function readAnswer(prompt: string, { hidden }: { hidden: boolean }): Promise<string> {
    return new Promise((resolve, reject) => {
      const terminal = createInterface({ input, output: hidden ? discardingOutput() : output, terminal: true });
      if (hidden) output.write(prompt);
      const cancel = () => {
        say('');
        reject(new PromptClosedError('入力が中断されました'));
      };
      terminal.once('close', cancel);
      terminal.question(hidden ? '' : prompt, (answer) => {
        // まとめて貼り付けられた続きを画面に出さないように、続きが処理される前に閉じる
        terminal.off('close', cancel).close();
        if (hidden) say('');
        resolve(answer.trim());
      });
    });
  }

  async function readRequired(prompt: string, options: { hidden: boolean }): Promise<string> {
    for (;;) {
      const answer = await readAnswer(prompt, options);
      if (answer) return answer;
    }
  }

  return {
    async ask(question, defaultAnswer) {
      if (defaultAnswer === undefined) return readRequired(`${mark} ${question}: `, { hidden: false });
      return (await readAnswer(`${mark} ${question} [${defaultAnswer}]: `, { hidden: false })) || defaultAnswer;
    },
    secret: (question) => readRequired(`${mark} ${question}（入力内容は表示されません）: `, { hidden: true }),
    async choose(question, options) {
      let selected = 0;
      const height = Math.min(options.length, MAX_VISIBLE_OPTIONS);
      const draw = () => {
        const first = Math.min(Math.max(selected - Math.floor(height / 2), 0), options.length - height);
        const lines = options.slice(first, first + height).map((option, index) =>
          first + index === selected ? paint('green', `❯ ${option}`) : `  ${option}`);
        const position = height < options.length ? paint('dim', `（${selected + 1}/${options.length}）`) : '';
        output.write(lines.join('\n') + position);
      };
      const move = (_text: string | undefined, { name }: Key) => {
        if (name !== 'up' && name !== 'down') return;
        selected = (selected + (name === 'down' ? 1 : -1) + options.length) % options.length;
        cursorTo(output, 0);
        moveCursor(output, 0, 1 - height);
        clearScreenDown(output);
        draw();
      };
      say(`${mark} ${question}${paint('dim', '（↑↓ で移動、Enter で決定）')}`);
      draw();
      input.on('keypress', move);
      try {
        await readAnswer('', { hidden: true });
      } finally {
        input.off('keypress', move);
      }
      return selected;
    },
  };
}
