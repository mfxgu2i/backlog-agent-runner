import { start } from '../../src/daemon/main.ts';

const [configPath, backlogBaseUrl] = process.argv.slice(2) as [string, string];
try {
  await start({ configPath, backlogBaseUrl, env: process.env });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
