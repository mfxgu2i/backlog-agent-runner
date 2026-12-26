import { start } from '../../src/daemon/main.ts';

const [directory, backlogBaseUrl] = process.argv.slice(2) as [string, string];
try {
  await start({ directory, backlogBaseUrl, env: process.env });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
