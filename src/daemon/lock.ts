import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCK_FILE = 'daemon.lock';
const SQLITE_BUSY = 5;

// 参照がなくなると、ガベージコレクションが接続を閉じ、ロックも外れる
const held = new Set<DatabaseSync>();

export function acquireLock(directory: string): { release(): void } | undefined {
  const database = new DatabaseSync(join(directory, LOCK_FILE), { timeout: 0 });
  try {
    database.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
  held.add(database);
  return {
    release() {
      held.delete(database);
      database.close();
    },
  };
}
