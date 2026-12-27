import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { PromptClosedError, terminalPrompter, type Prompter } from '../../src/init/prompter.ts';
import { until } from '../support/until.ts';

let input: PassThrough;
let prompter: Prompter;
let shownText: string;
const shown = () => shownText;

beforeEach(() => {
  input = new PassThrough();
  const output = new PassThrough();
  shownText = '';
  output.setEncoding('utf8').on('data', (text: string) => { shownText += text; });
  prompter = terminalPrompter(input, output);
});

test('API キーは、入力しても出力に現れない', async () => {
  const answer = prompter.secret('API キー');
  input.write('sk-secret\r');
  assert.equal(await answer, 'sk-secret');
  assert.ok(!shown().includes('sk-secret'));
  assert.ok(shown().includes('API キー'));
});

test('API キーの質問は、端末のエコーを切ってから表示する', async () => {
  let echo = true;
  const echoWhenShown: boolean[] = [];
  const terminal = Object.assign(new PassThrough(), { setRawMode: (raw: boolean) => { echo = !raw; } });
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (String(chunk).includes('API キー')) echoWhenShown.push(echo);
      done();
    },
  });
  const answer = terminalPrompter(terminal, output).secret('API キー');
  terminal.write('sk-secret\r');
  await answer;
  assert.deepEqual(echoWhenShown, [false]);
  assert.equal(echo, true);
});

test('次の質問の答えまでまとめて貼り付けても、表示せず、次の質問で答えを待つ', async () => {
  const host = prompter.ask('ホスト名');
  input.write('example\rsk-secret\r');
  assert.equal(await host, 'example');
  const key = prompter.secret('API キー');
  await until(() => shown().includes('API キー'));
  input.write('sk-typed\r');
  assert.equal(await key, 'sk-typed');
  assert.ok(!shown().includes('sk-'), shown());
});

test('API キーのあとの質問では、入力がまた表示される', async () => {
  const secret = prompter.secret('API キー');
  input.write('sk-secret\r');
  await secret;
  const answer = prompter.ask('プロジェクト');
  input.write('SITE\r');
  assert.equal(await answer, 'SITE');
  assert.ok(shown().includes('SITE'));
});

test('何も入れなければ、標準の答えを使う', async () => {
  const answer = prompter.ask('ブランチ', 'main');
  input.write('\r');
  assert.equal(await answer, 'main');
  assert.ok(shown().includes('main'));
});

test('標準の答えがなく、空白だけなら、もう一度質問する', async () => {
  const answer = prompter.ask('プロジェクト');
  input.write('  \r');
  await until(() => shown().split('プロジェクト').length > 2);
  input.write(' SITE \r');
  assert.equal(await answer, 'SITE');
});

test('質問の頭に ? を付ける', async () => {
  for (const [question, asked, typed] of [
    ['ブランチ', () => prompter.ask('ブランチ'), 'main'], ['API キー', () => prompter.secret('API キー'), 'sk'],
    ['リポジトリ', () => prompter.choose('リポジトリ', ['website']), '1'],
  ] as const) {
    const answer = asked();
    input.write(`${typed}\r`);
    await answer;
    assert.ok(shown().includes(`? ${question}`), shown());
  }
});

test('一覧にない番号なら、もう一度質問する', async () => {
  const answer = prompter.choose('リポジトリ', ['website', 'shop']);
  input.write('3\r');
  await until(() => shown().split('リポジトリ').length > 2);
  input.write('2\r');
  assert.equal(await answer, 1);
  assert.match(shown(), /1[^\n]*website[\s\S]*2[^\n]*shop/);
});

for (const [name, key] of [['Ctrl+C', '\x03'], ['Ctrl+D', '\x04']] as const) {
  test(`${name} を押すと、PromptClosedError で終わる`, async () => {
    const answer = prompter.secret('API キー');
    input.write(key);
    await assert.rejects(answer, PromptClosedError);
  });
}

test('入力が終わると、PromptClosedError で終わる', async () => {
  const answer = prompter.ask('プロジェクト');
  input.end();
  await assert.rejects(answer, PromptClosedError);
});
