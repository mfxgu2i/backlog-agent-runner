import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readIfExists } from '../daemon/files.ts';
import {
  commandError, execute, RESTART_SECONDS, SERVICE_NAME, STOP_TIMEOUT_SECONDS, type Registration, type ServiceManager,
} from './manager.ts';

const NOT_LOADED = [112, 113];
const STOP_LIMIT_MS = (STOP_TIMEOUT_SECONDS + 10) * 1000;

const xmlEscapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const string = (text: string) => `<string>${text.replace(/[&<>]/g, (each) => xmlEscapes[each]!)}</string>`;

export function plistFor(name: string, { command, path, logFile }: Registration): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(name)}
  <key>ProgramArguments</key>
  <array>
    ${command.map(string).join('\n    ')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${string(path)}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${RESTART_SECONDS}</integer>
  <key>ExitTimeOut</key>
  <integer>${STOP_TIMEOUT_SECONDS}</integer>
  <key>StandardOutPath</key>
  ${string(logFile)}
  <key>StandardErrorPath</key>
  ${string(logFile)}
</dict>
</plist>
`;
}

export function launchdManager(
  { name = SERVICE_NAME, directory = join(homedir(), 'Library', 'LaunchAgents') } = {},
): ServiceManager {
  const domain = `gui/${process.getuid!()}`;
  const target = `${domain}/${name}`;
  const plist = join(directory, `${name}.plist`);
  const launchctl = (...args: string[]) => execute('launchctl', args, ['PATH', 'HOME']);

  async function describeService(): Promise<string | undefined> {
    const result = await launchctl('print', target);
    if (NOT_LOADED.includes(result.code)) return undefined;
    if (result.code !== 0) throw commandError('launchctl print', result);
    return result.stdout;
  }

  async function stopAndWait(): Promise<void> {
    const result = await launchctl('bootout', target);
    if (result.code !== 0) throw commandError('launchctl bootout', result);
    const deadline = Date.now() + STOP_LIMIT_MS;
    while (await describeService() !== undefined) {
      if (Date.now() > deadline) throw new Error(`${name} が、${STOP_LIMIT_MS / 1000}秒待っても停止しませんでした`);
      await sleep(500);
    }
  }

  return {
    async assertAvailable() {
      const result = await launchctl('print', domain);
      if (result.code === 0) return;
      throw new Error(`launchd に登録できませんでした。画面からログインしたユーザーで実行してください\n${result.stderr.trim()}`);
    },
    isRegistered: async () => await readIfExists(plist) !== undefined,
    async runningPid() {
      const pid = /^\tpid = (\d+)$/m.exec(await describeService() ?? '')?.[1];
      return pid === undefined ? undefined : Number(pid);
    },
    async register(registration) {
      await mkdir(directory, { recursive: true });
      await writeFile(plist, plistFor(name, registration));
      const result = await launchctl('bootstrap', domain, plist);
      if (result.code !== 0) throw commandError('launchctl bootstrap', result);
    },
    async unregister() {
      if (await describeService() !== undefined) await stopAndWait();
      await rm(plist, { force: true });
    },
    advice: async () => undefined,
  };
}
