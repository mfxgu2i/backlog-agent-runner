import { isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export type ProjectConfig = {
  key: string; repository: string; baseBranch: string;
  targetBranch: string; dockerfile?: string | undefined; verify: string;
};
export type Config = {
  backlog: { host: string };
  dataDir: string;
  pollSeconds: number;
  limits: { workMinutes: number; verifyMinutes: number; usd: number };
  projects: ProjectConfig[];
};
export const NO_VERIFICATION = 'none';

const text = z.string().regex(/\S/, '空白以外の文字を含めてください');
const positive = z.number().positive();

const schema = z.strictObject({
  backlog: z.strictObject({ host: text }),
  dataDir: text.refine(isAbsolute, '絶対パスで指定してください'),
  pollSeconds: z.number().min(60),
  limits: z.strictObject({ workMinutes: positive, verifyMinutes: positive, usd: positive }),
  projects: z
    .record(text, z.strictObject({
      repository: text, baseBranch: text, targetBranch: text, dockerfile: text.optional(), verify: text,
    }))
    .refine((projects) => Object.keys(projects).length > 0, '1件以上指定してください'),
});

export function parseConfig(yamlText: string): Config {
  const result = schema.safeParse(parse(yamlText));
  if (!result.success) {
    throw new Error(`設定に誤りがあります\n${z.prettifyError(result.error)}`);
  }
  const { projects, ...rest } = result.data;
  return { ...rest, projects: Object.entries(projects).map(([key, project]) => ({ key, ...project })) };
}
