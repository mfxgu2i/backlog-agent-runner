#!/usr/bin/env node
import { messageOf } from './daemon/error-message.ts';
import { nodeVersionProblem } from './node-version.ts';

const problem = nodeVersionProblem(process.versions.node);
if (problem) {
  console.error(problem);
  process.exit(1);
}
// 古い Node.js でも上の確認まで届くように、ほかのファイルはあとから読み込む
const { runCommand } = await import('./commands.ts');
const { logger } = await import('./logger.ts');
try {
  await runCommand(process.argv.slice(2));
} catch (error) {
  logger.error('error', messageOf(error));
  process.exit(1);
}
