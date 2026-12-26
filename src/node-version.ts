export const REQUIRED_NODE_MAJOR = 26;

export function nodeVersionProblem(version: string): string | undefined {
  if (Number(version.split('.')[0]) >= REQUIRED_NODE_MAJOR) return undefined;
  return `Node.js ${REQUIRED_NODE_MAJOR} 以降が必要です（いまは ${version}）`;
}
