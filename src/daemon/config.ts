import { isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export const NO_VERIFICATION = 'none';

const text = z.string().regex(/\S/, '空白以外の文字を含めてください');
const positive = z.number().positive();
const hostName = z.string().regex(
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/i,
  'ホスト名だけを書いてください（IP アドレス、ワイルドカード、URL、ポートは書けません）',
);

const projectSchema = z.strictObject({
  repository: text, baseBranch: text, targetBranch: text, dockerfile: text.optional(), verify: text,
  projectSearch: z.boolean().default(true), allowedHosts: z.array(hostName).default([]),
});
const schema = z.strictObject({
  backlog: z.strictObject({ host: text }),
  dataDir: text.refine(isAbsolute, '絶対パスで指定してください'),
  pollSeconds: z.number().min(60),
  limits: z.strictObject({
    workMinutes: positive, verifyMinutes: positive, usd: positive, memoryGb: positive.default(6),
  }),
  projects: z
    .record(text, projectSchema)
    .refine((projects) => Object.keys(projects).length > 0, '1件以上指定してください'),
});

export type ProjectConfig = { key: string } & z.infer<typeof projectSchema>;
export type Config = Omit<z.infer<typeof schema>, 'projects'> & { projects: ProjectConfig[] };

export function parseConfig(yamlText: string): Config {
  const result = schema.safeParse(parse(yamlText));
  if (!result.success) {
    throw new Error(`設定に誤りがあります\n${z.prettifyError(result.error)}`);
  }
  const { projects, ...rest } = result.data;
  return { ...rest, projects: Object.entries(projects).map(([key, project]) => ({ key, ...project })) };
}
