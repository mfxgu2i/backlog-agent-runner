import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { User } from '../../src/daemon/backlog.ts';
import { decideRequester } from '../../src/daemon/requester.ts';
import { AI, comment, issue } from '../support/fixtures.ts';

const alice: User = { id: 1, name: 'alice' };
const bob: User = { id: 2, name: 'bob' };

const assignedTo = (name: string, by: User | null) =>
  comment({ createdUser: by, changeLog: [{ field: 'assigner', newValue: name, originalValue: null }] });

test('最後に担当者をエージェント用アカウントに変えた人を選ぶ', () => {
  const comments = [assignedTo(AI.name, alice), assignedTo(alice.name, AI), assignedTo(AI.name, bob)];
  assert.deepEqual(decideRequester({ issue: issue({ createdUser: alice }), comments, ai: AI, members: [alice, bob, AI] }), bob);
});

test('担当者の変更がなければ課題の作成者を選ぶ', () => {
  assert.deepEqual(decideRequester({ issue: issue({ createdUser: alice }), comments: [], ai: AI, members: [alice, AI] }), alice);
});

test('担当者以外の変更や、エージェント用アカウント以外への担当者の変更は数えない', () => {
  const comments = [
    comment({ createdUser: bob, changeLog: [{ field: 'summary', newValue: AI.name, originalValue: null }] }),
    assignedTo(bob.name, bob),
  ];
  assert.deepEqual(decideRequester({ issue: issue({ createdUser: alice }), comments, ai: AI, members: [alice, bob, AI] }), alice);
});

test('エージェント用アカウントに変えた人が分からなければ、作成者で代わりにしない', () => {
  const comments = [assignedTo(AI.name, bob), assignedTo(AI.name, null)];
  assert.equal(decideRequester({ issue: issue({ createdUser: alice }), comments, ai: AI, members: [alice, bob, AI] }), undefined);
});

test('人が同じかどうかは id で見る', () => {
  const renamed = { id: alice.id, name: '改名後' };
  assert.deepEqual(decideRequester({ issue: issue({ createdUser: alice }), comments: [], ai: AI, members: [renamed] }), renamed);
  const sameName = { id: 3, name: alice.name };
  assert.equal(decideRequester({ issue: issue({ createdUser: alice }), comments: [], ai: AI, members: [sameName] }), undefined);
});

test('エージェント用アカウント自身や、メンバーでない人は選ばない', () => {
  assert.equal(decideRequester({ issue: issue({ createdUser: AI }), comments: [], ai: AI, members: [alice, AI] }), undefined);
  assert.equal(decideRequester({ issue: issue({ createdUser: bob }), comments: [], ai: AI, members: [alice, AI] }), undefined);
});
