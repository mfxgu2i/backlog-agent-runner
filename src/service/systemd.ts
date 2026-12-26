import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { messageOf } from '../daemon/error-message.ts';
import { readIfExists } from '../daemon/files.ts';
import {
  commandError, execute, RESTART_SECONDS, SERVICE_NAME, STOP_TIMEOUT_SECONDS, type Registration, type ServiceManager,
} from './manager.ts';

const LINGER_ADVICE = `いまの設定では、ログアウトすると常駐も止まります。
ログアウトしたあとや、マシンが起動した直後も動かすには、次のコマンドを実行してください。管理者の権限が要ることがあります。
  loginctl enable-linger`;

const escapeSpecifiers = (text: string) => text.replaceAll('%', '%%');
const quote = (text: string) => `"${escapeSpecifiers(text).replace(/["\\]/g, '\\$&')}"`;
const quoteArgument = (text: string) => quote(text).replaceAll('$', () => '$$');

export function unitFor({ command, path, logFile }: Registration): string {
  return `[Unit]
Description=${SERVICE_NAME}

[Service]
ExecStart=${command.map(quoteArgument).join(' ')}
Environment=${quote(`PATH=${path}`)}
Restart=on-failure
RestartSec=${RESTART_SECONDS}
TimeoutStopSec=${STOP_TIMEOUT_SECONDS}
KillMode=mixed
StandardOutput=append:${escapeSpecifiers(logFile)}
StandardError=append:${escapeSpecifiers(logFile)}

[Install]
WantedBy=default.target
`;
}

export function systemdManager(): ServiceManager {
  const unit = `${SERVICE_NAME}.service`;
  const directory = join(homedir(), '.config', 'systemd', 'user');
  const unitFile = join(directory, unit);
  const variables = ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

  async function systemctl(...args: string[]): Promise<string> {
    const result = await execute('systemctl', ['--user', ...args], variables);
    if (result.code !== 0) throw commandError(`systemctl --user ${args[0]}`, result);
    return result.stdout.trim();
  }

  const isRegistered = async () => await readIfExists(unitFile) !== undefined;

  return {
    async assertAvailable() {
      await systemctl('show-environment').catch((error: unknown) => {
        throw new Error([
          'systemd のユーザーのサービスを使えません。backlog-agent-runner start を、ほかの方法で動かし続けてください。',
          messageOf(error),
        ].join('\n'), { cause: error });
      });
    },
    isRegistered,
    async runningPid() {
      return Number(await systemctl('show', '--property=MainPID', '--value', unit)) || undefined;
    },
    async register(registration) {
      await mkdir(directory, { recursive: true });
      await writeFile(unitFile, unitFor(registration));
      await systemctl('daemon-reload');
      await systemctl('enable', '--now', unit);
    },
    async unregister() {
      if (!await isRegistered()) return;
      await systemctl('disable', '--now', unit);
      await rm(unitFile);
      await systemctl('daemon-reload');
    },
    async advice() {
      const { stdout } = await execute(
        'loginctl', ['show-user', userInfo().username, '--property=Linger', '--value'], variables);
      return stdout.trim() === 'yes' ? undefined : LINGER_ADVICE;
    },
  };
}
