import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DocumentNode } from '../../src/daemon/backlog.ts';
import { writeDocumentIndex } from '../../src/daemon/documents.ts';

async function indexOf(t: TestContext, documents: DocumentNode[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'documents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeDocumentIndex(directory, documents);
  return readFile(join(directory, 'documents.md'), 'utf8');
}

test('ドキュメントの ID と題名を、階層のとおりに字下げして書く', async (t) => {
  const documents = [{ id: 'a', name: '公式サイト', children: [{ id: 'b', name: '公開の手順' }] }, { id: 'c' }];
  assert.equal(await indexOf(t, documents), '# ドキュメントの一覧\n\n- a 公式サイト\n  - b 公開の手順\n- c （題名なし）\n');
});

test('ドキュメントが1件もなければ、そのことを書く', async (t) => {
  assert.equal(await indexOf(t, []), '# ドキュメントの一覧\n\nドキュメントはありません。\n');
});
