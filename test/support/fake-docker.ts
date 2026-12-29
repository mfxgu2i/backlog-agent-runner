import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const built = (tag) => __dirname + '/' + encodeURIComponent(tag);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
if (args[0] === 'version') {
  const version = __dirname + '/docker-version';
  console.log(fs.existsSync(version) ? fs.readFileSync(version, 'utf8') : '28.0.0');
}
if (args[0] === 'build') {
  if (fs.existsSync(__dirname + '/fail-build')) process.exit(1);
  if (fs.existsSync(__dirname + '/hang-build')) return setTimeout(() => {}, 15_000);
  fs.writeFileSync(built(args[args.indexOf('--tag') + 1]), '');
}
if (args[0] === 'image') {
  const name = args.at(-1);
  if (fs.existsSync(built(name))) console.log('id-of-' + name);
}
`;

export async function installFakeDocker(binDir: string): Promise<void> {
  await writeFile(join(binDir, 'docker'), script);
  await chmod(join(binDir, 'docker'), 0o755);
}

export const failBuilds = (binDir: string) => writeFile(join(binDir, 'fail-build'), '');
export const hangBuilds = (binDir: string) => writeFile(join(binDir, 'hang-build'), '');
export const setDockerVersion = (binDir: string, version: string) => writeFile(join(binDir, 'docker-version'), version);
