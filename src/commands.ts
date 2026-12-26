import { homedir } from 'node:os';
import { join } from 'node:path';
import { messageOf } from './daemon/error-message.ts';
import { log, start } from './daemon/main.ts';
import { init } from './init/init.ts';
import { terminalPrompter } from './init/prompter.ts';

const USAGE = `使い方:
  backlog-agent-runner init               質問に答えて、設定を作る
  backlog-agent-runner start              依頼を待って処理する
  backlog-agent-runner service install    常駐を OS に登録し、動かし始める
  backlog-agent-runner service status     常駐の状態を示す
  backlog-agent-runner service uninstall  常駐を止め、登録を消す`;

const directory = () => join(homedir(), '.backlog-agent-runner');

async function startOrExit(): Promise<never> {
  try {
    return await start({ directory: directory(), env: process.env });
  } catch (error) {
    log(messageOf(error));
    process.exit(1);
  }
}

function initFromTerminal(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('init は質問に答えて設定を作るので、端末で実行してください');
  return init({ directory: directory(), prompter: terminalPrompter(process.stdin, process.stdout) });
}

export async function runCommand(args: string[]): Promise<void> {
  switch (args.join(' ')) {
    case 'init': return initFromTerminal();
    case 'start': return startOrExit();
    default: throw new Error(USAGE);
  }
}
