import { createInterface } from 'node:readline';
import { Writable, type Readable } from 'node:stream';

export type Prompter = {
  ask(question: string, defaultAnswer?: string): Promise<string>;
  secret(question: string): Promise<string>;
  choose(question: string, options: string[]): Promise<number>;
  say(message: string): void;
};

export class PromptClosedError extends Error {}

const discardingOutput = () => new Writable({ write: (_chunk, _encoding, done) => done() });

export function terminalPrompter(input: Readable, output: Writable): Prompter {
  const say = (message: string) => void output.write(`${message}\n`);

  function readAnswer(prompt: string, { hidden }: { hidden: boolean }): Promise<string> {
    return new Promise((resolve, reject) => {
      const terminal = createInterface({ input, output: hidden ? discardingOutput() : output, terminal: true });
      if (hidden) output.write(prompt);
      const cancel = () => {
        say('');
        reject(new PromptClosedError('入力が途中で終わりました'));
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
    say,
    async ask(question, defaultAnswer) {
      if (defaultAnswer === undefined) return readRequired(`${question}: `, { hidden: false });
      return (await readAnswer(`${question} [${defaultAnswer}]: `, { hidden: false })) || defaultAnswer;
    },
    secret: (question) => readRequired(`${question}（入力は表示しません）: `, { hidden: true }),
    async choose(question, options) {
      for (;;) {
        say([question, ...options.map((option, index) => `  ${index + 1}) ${option}`)].join('\n'));
        const index = Number(await readRequired('番号: ', { hidden: false })) - 1;
        if (options[index] !== undefined) return index;
      }
    },
  };
}
