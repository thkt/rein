import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { hasErrorCode } from './values.ts';
import { canPublish } from './record-publication.ts';

export function withRecordLock<T>(directory: string, action: (db: Database) => T) {
  const path = join(directory, 'writers.sqlite');
  const db = new Database(path);
  try {
    db.run('PRAGMA busy_timeout = 10000');
    return db.transaction(() => action(db)).immediate();
  } catch (error) {
    if (hasErrorCode(error, 'SQLITE_NOTADB') || hasErrorCode(error, 'SQLITE_CORRUPT')) {
      throw new Error(
        `保存順の管理ファイルが壊れています: ${path}。すべての検査を停止してから writers.sqlite と付随ファイルを退避し、全件を再実行してください`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    db.close();
  }
}

export function verificationTicket(directory: string) {
  return withRecordLock(directory, (db) => {
    db.run(
      'CREATE TABLE IF NOT EXISTS verification (id INTEGER PRIMARY KEY, issued INTEGER, published INTEGER)',
    );
    db.run(
      'INSERT INTO verification VALUES (1, 1, 0) ON CONFLICT(id) DO UPDATE SET issued = issued + 1',
    );
    return db.query<{ issued: number }, []>('SELECT issued FROM verification WHERE id=1').get()
      ?.issued;
  });
}

function current(db: Database, ticket: number) {
  const row = db
    .query<{ published: number }, []>('SELECT published FROM verification WHERE id=1')
    .get();
  return row !== null && canPublish(ticket, row.published);
}

export function publishVerification(directory: string, ticket: number, publish: () => void) {
  const claimed = withRecordLock(directory, (db) => {
    if (!current(db, ticket)) {
      return false;
    }
    db.run('UPDATE verification SET published = ? WHERE id=1', [ticket]);
    return true;
  });
  if (claimed) {
    withRecordLock(directory, (db) => {
      if (current(db, ticket)) {
        publish();
      }
    });
  }
}
