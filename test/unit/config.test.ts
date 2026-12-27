import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NO_VERIFICATION, parseConfig } from '../../src/daemon/config.ts';

const example = readFileSync('config.example.yaml', 'utf8');
const without = (line: RegExp) => example.replace(line, '');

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
