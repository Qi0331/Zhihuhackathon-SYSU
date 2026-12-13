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
  // Keep the previous events schema readable by the serial host on rollback.
  db.exec(`CREATE TABLE IF NOT EXISTS delivery (
    id TEXT PRIMARY KEY, task TEXT, level TEXT, stage TEXT, attempts INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS by_task ON delivery(task);
  UPDATE delivery SET stage='uncertain' WHERE stage IN ('sent','accepted','audio');`);
  const put = db.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)');
  const insert = db.prepare('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?)');
  const pending = db.prepare(`SELECT e.*,d.task,d.level FROM events e LEFT JOIN delivery d USING(id)
    WHERE pending=1 ORDER BY e.rowid LIMIT 1`);
  const ranked = db.prepare(`SELECT e.*,d.task,d.level FROM events e LEFT JOIN delivery d USING(id)
    WHERE pending=1 ORDER BY CASE
      WHEN kind IN ('task.completed','task.cancelled','task.failed') THEN 1
      WHEN kind='task.needs_user' OR level='L2' THEN 0
      ELSE 2 END, e.rowid`);
  const retryAt = new Map();
  const question = db.prepare(`SELECT stage FROM events JOIN delivery USING(id)
    WHERE session=? AND version=? AND task=? AND (kind='task.needs_user' OR level='L2')
      AND stage NOT IN ('filtered','obsolete') ORDER BY events.rowid DESC LIMIT 1`);
  const terminal = db.prepare(`SELECT e.*,d.task,d.level FROM events e JOIN delivery d USING(id)
    WHERE session=? AND version=? AND task=? AND kind IN ('task.completed','task.cancelled','task.failed')
      AND d.stage NOT IN ('filtered','obsolete') AND (?=0 OR pending=1) LIMIT 1`);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { fn(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function mark(id, stage) {
    const clear = ['played', 'obsolete', 'delivered'].includes(stage);
    db.prepare('UPDATE events SET pending=?, summary=CASE WHEN ? THEN ? ELSE summary END WHERE id=?')
      .run(Number(stage === 'pending'), Number(clear), '', id);
    db.prepare(`INSERT INTO delivery(id,stage,attempts) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,attempts=attempts+excluded.attempts`)
      .run(id, stage, Number(stage === 'sent'));
  }
  return {
    cursor: db.prepare("SELECT value FROM state WHERE key='cursor'").get()?.value,
    applySnapshot(data, cursorField) {
      if (!data || !Object.hasOwn(data, cursorField)) throw new Error('Sync cursor field missing');
      const cursor = data[cursorField];
      if (cursor !== null && (typeof cursor !== 'string' || !cursor || /[^!-~]/.test(cursor))) throw new Error('Invalid snapshot cursor');
      put.run('snapshot', JSON.stringify(data));
      return cursor;
    },
    enqueue(event, speak, status, schedule = false, extended = false) {
      transaction(() => {
        const { event_id: id, session_id: session, binding_version_at_event: version, task_id: task } = event;
        if (!insert.run(id, session, version, speak ? event.summary : '', event.type, status, Number(speak)).changes) return;
        if (schedule && speak && task) {
          for (const old of db.prepare(`SELECT id FROM events JOIN delivery USING(id) WHERE session=? AND version=?
            AND task=? AND pending=1 AND ((level='L1' AND kind='task.progress')
              OR (? AND (kind='task.needs_user' OR level='L2')))`).all(session, version, task,
              Number(extended && ['task.completed','task.failed','task.cancelled'].includes(event.type)))) {
            mark(old.id, 'obsolete');
          }
        }
        db.prepare('INSERT INTO delivery(id,task,level,stage) VALUES(?,?,?,?)')
          .run(id, task ?? null, event.level ?? null, speak ? 'pending' : 'filtered');
      });
    },
    terminal: (owner, queued = false) => terminal.get(owner.session, owner.version, owner.task, Number(queued)),
    stage: id => db.prepare('SELECT stage, attempts FROM delivery WHERE id=?').get(id),
    uncertain: () => db.prepare("SELECT count(*) AS n FROM delivery WHERE stage='uncertain'").get().n,
    mark: (id, stage) => transaction(() => mark(id, stage)),
    checkpoint(id) { put.run('cursor', id); },
    retryQuestion(id) { retryAt.set(id, performance.now() + 1000); },
    pending(priority = false) {
      if (!priority) return pending.get();
      for (const [id, at] of retryAt) if (performance.now() >= at) retryAt.delete(id);
      for (const row of ranked.iterate()) if (!retryAt.has(row.id)) return row;
    },
    question: owner => question.get(owner.session, owner.version, owner.task),
    finish: id => transaction(() => mark(id, 'delivered')),
    close: () => db.close()
  };
}
