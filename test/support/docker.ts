import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const testImage = 'backlog-agent-runner-test-git';

export async function buildTestImage(): Promise<void> {
  const building = execFileAsync('docker', ['build', '-t', testImage, '-'], { maxBuffer: 64 * 1024 * 1024 });
  building.child.stdin?.end(`FROM node:26-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
`);
  await building;
}

export async function containerExists(name: string): Promise<boolean> {
  const { stdout } = await execFileAsync('docker', ['ps', '--all', '--quiet', '--filter', `name=^/${name}$`]);
  return stdout.trim() !== '';
}
