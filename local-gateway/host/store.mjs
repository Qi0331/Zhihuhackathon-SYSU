import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

export function openStore(origin, profile, directory = join(homedir(), '.qi-gateway')) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify([new URL(origin).origin, profile])).digest('hex');
  const db = new DatabaseSync(join(directory, key + '.sqlite'));
  db.exec(`PRAGMA locking_mode=EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(
      id TEXT PRIMARY KEY, session TEXT NOT NULL, version INTEGER NOT NULL,
      summary TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, pending INTEGER NOT NULL
    );`);
  const put = db.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)');
  const insert = db.prepare('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?)');
  const pending = db.prepare('SELECT * FROM events WHERE pending=1 ORDER BY rowid LIMIT 1');
  const finish = db.prepare('UPDATE events SET pending=0 WHERE id=?');
  return {
    cursor: db.prepare("SELECT value FROM state WHERE key='cursor'").get()?.value,
    applySnapshot(data, cursorField) {
      if (!data || !Object.hasOwn(data, cursorField)) throw new Error('Sync cursor field missing');
      const cursor = data[cursorField];
      if (cursor !== null && (typeof cursor !== 'string' || !cursor || /[^!-~]/.test(cursor))) throw new Error('Invalid snapshot cursor');
      put.run('snapshot', JSON.stringify(data));
      return cursor;
    },
    enqueue(event, speak, status) {
      insert.run(event.event_id, event.session_id, event.binding_version_at_event, event.summary, event.type, status, Number(speak));
    },
    checkpoint(id) { put.run('cursor', id); },
    pending: () => pending.get(),
    finish: id => finish.run(id),
    close: () => db.close()
  };
}
