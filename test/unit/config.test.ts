import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NO_VERIFICATION, parseConfig } from '../../src/daemon/config.ts';

const example = readFileSync('config.example.yaml', 'utf8');
const without = (line: RegExp) => example.replace(line, '');
const allowedHostsLines = /^ +allowedHosts:\n(?: +- .*\n)+/m;
const withHosts = (...hosts: string[]) =>
  without(allowedHostsLines).replace(/^( +)verify:/m, `$1allowedHosts: ${JSON.stringify(hosts)}\n$1verify:`);

test('設定の例を読める', () => {
  const config = parseConfig(example);
  assert.equal(config.pollSeconds, 60);
  assert.deepEqual(config.limits, { workMinutes: 60, verifyMinutes: 15, usd: 5, memoryGb: 6 });
  assert.equal(config.projects[0]?.key, 'PROJ');
  assert.equal(config.projects[0]?.targetBranch, 'staging');
});

test('verify がなければ、項目の場所を示して失敗する', () => {
  assert.throws(() => parseConfig(without(/^ +verify:.*$/m)), /projects\.PROJ\.verify/);
});

test('知らない項目があれば失敗する', () => {
  assert.throws(() => parseConfig(example.replace('verify:', 'verfiy:')), /verfiy/);
});

test('memoryGb は省け、省けば6になる', () => {
  assert.equal(parseConfig(example.replace('memoryGb: 6', 'memoryGb: 1.5')).limits.memoryGb, 1.5);
  assert.equal(parseConfig(without(/^ +memoryGb:.*\n/m)).limits.memoryGb, 6);
});

test('dockerfile は省ける', () => {
  assert.equal(parseConfig(example).projects[0]?.dockerfile, 'proj/Dockerfile');
  assert.equal(parseConfig(without(/^ +dockerfile:.*$/m)).projects[0]?.dockerfile, undefined);
});

test('dataDir が相対パスなら失敗する', () => {
  assert.throws(() => parseConfig(example.replace(/^dataDir:.*$/m, 'dataDir: data')), /dataDir/);
});

test('verify: none を受け付ける', () => {
  const config = parseConfig(example.replace(/^( +verify:).*$/m, '$1 none'));
  assert.equal(config.projects[0]?.verify, NO_VERIFICATION);
});

test('数値が正でなければ失敗する', () => {
  assert.throws(() => parseConfig(example.replace('usd: 5', 'usd: 0')), /limits\.usd/);
});

test('pollSeconds が60より短ければ失敗する', () => {
  assert.throws(() => parseConfig(example.replace('pollSeconds: 60', 'pollSeconds: 59')), /pollSeconds/);
});

test('projects が空なら失敗する', () => {
  assert.throws(() => parseConfig(example.replace(/^projects:[\s\S]*$/m, 'projects: {}')), /projects/);
});

test('verify が空白だけなら失敗する', () => {
  assert.throws(() => parseConfig(example.replace(/^( +verify:).*$/m, "$1 '  '")), /projects\.PROJ\.verify/);
});

test('projectSearch は省けて、省くと true になる', () => {
  assert.equal(parseConfig(without(/^ +projectSearch:.*$/m)).projects[0]?.projectSearch, true);
});

test('projectSearch に false を書ける', () => {
  const config = parseConfig(example.replace('projectSearch: true', 'projectSearch: false'));
  assert.equal(config.projects[0]?.projectSearch, false);
});

test('allowedHosts は省けて、省くと空になる', () => {
  assert.deepEqual(parseConfig(example).projects[0]?.allowedHosts, ['repo.packagist.org']);
  assert.deepEqual(parseConfig(without(allowedHostsLines)).projects[0]?.allowedHosts, []);
});

test('allowedHosts にホスト名を書ける', () => {
  const hosts = ['repo.packagist.org', 'xn--eckwd4c7c.xn--zckzah'];
  assert.deepEqual(parseConfig(withHosts(...hosts)).projects[0]?.allowedHosts, hosts);
});

for (const host of [
  'https://example.com', 'example.com/', 'example.com:8443', '.example.com', '*.example.com', 'example.com.',
  '192.0.2.1', '[2001:db8::1]', '2001:db8::1', '0x7f.1', 'localhost', 'a b.example.com', '',
]) {
  test(`allowedHosts に「${host}」は書けない`, () => {
    assert.throws(() => parseConfig(withHosts(host)), (error: Error) =>
      /allowedHosts/.test(error.message) && /ホスト名だけを書いてください/.test(error.message));
  });
}
