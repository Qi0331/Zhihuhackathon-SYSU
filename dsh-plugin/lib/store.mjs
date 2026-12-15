import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

export const initialCursor = 'evt-000000000000';
const minimumRetentionMs = 24 * 60 * 60 * 1000;
const minimumEvents = 10000;
const formatId = (seq) => `evt-${String(seq).padStart(12, '0')}`;
const parse = (row) => row && JSON.parse(row.value);

export function openStore(dataDir) {
  // A separate SQLite writer lock is released by the OS on process exit. Two
  // live hosts must not independently follow sessions for the same data dir.
  const owner = new DatabaseSync(join(dataDir, 'owner.sqlite'));
  let db;
  try {
    owner.exec('BEGIN IMMEDIATE');
    const databasePath = join(dataDir, 'state.sqlite');
    const initializing = !existsSync(databasePath);
    db = new DatabaseSync(databasePath);
    if (initializing) {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO state VALUES ('binding', '{"session_id":null,"binding_version":0}'),
          ('reporting', '{"mode":"brief","revision":0}');
        CREATE TABLE tasks (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, session TEXT NOT NULL, status TEXT NOT NULL,
          updated TEXT NOT NULL, value TEXT NOT NULL) STRICT;
        CREATE INDEX tasks_session ON tasks (session, updated DESC, id);
        CREATE TABLE requests (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, done INTEGER NOT NULL, value TEXT NOT NULL) STRICT;
        CREATE INDEX requests_expiry ON requests (done, updated);
        CREATE TABLE followers (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, value TEXT NOT NULL) STRICT;
        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    if (db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Unknown store version');
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    const readState = db.prepare('SELECT value FROM state WHERE key = ?');
    const writeState = db.prepare('UPDATE state SET value = ? WHERE key = ?');
    // Session history can still contain evidence after revocation, restart or a binding switch.
    const markKnowledge = db.prepare("INSERT OR IGNORE INTO state VALUES (?, 'true')");
    const readTask = db.prepare('SELECT value FROM tasks WHERE id = ?');
    const findTask = db.prepare('SELECT value FROM tasks WHERE request = ?');
    const listTasks = db.prepare(`SELECT value FROM tasks WHERE session = ? AND status NOT IN ('rejected', 'submitting')
      AND (? IS NULL OR status = ?) ORDER BY updated DESC, id LIMIT ?`);
    const activeTasks = db.prepare("SELECT value FROM tasks WHERE status NOT IN ('rejected','completed','failed','cancelled')");
    const sessionActiveTasks = db.prepare("SELECT value FROM tasks WHERE session = ? AND status NOT IN ('rejected','completed','failed','cancelled')");
    const liveSessions = db.prepare("SELECT DISTINCT session FROM tasks WHERE status NOT IN ('rejected','completed','failed','cancelled')");
    const writeTask = db.prepare(`INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated = excluded.updated, value = excluded.value`);
    const readRequest = db.prepare('SELECT value FROM requests WHERE id = ?');
    const writeRequest = db.prepare(`INSERT INTO requests VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, done = excluded.done, value = excluded.value`);
    const readFollower = db.prepare('SELECT value FROM followers WHERE id = ?');
    const writeFollower = db.prepare(`INSERT INTO followers VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value`);
    const tail = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events');
    const head = db.prepare('SELECT COALESCE(MIN(seq), 1) AS seq FROM events');
    const addEvent = db.prepare('INSERT INTO events (created, value) VALUES (?, ?)');
    const events = db.prepare('SELECT seq, value FROM events WHERE seq > ? ORDER BY seq LIMIT ?');
    const protectRecent = db.prepare('SELECT MIN(seq) AS seq FROM events WHERE created >= ?');
    const pruneEvents = db.prepare('DELETE FROM events WHERE seq <= ?');
    const pruneRequests = db.prepare(`DELETE FROM requests WHERE updated < ? AND (done = 1 OR
      (json_extract(value, '$.taskId') IS NULL AND json_extract(value, '$.sessionId') IS NULL))`);

    const binding = () => parse(readState.get('binding'));
    const reporting = () => parse(readState.get('reporting'));
    const initialBinding = binding();
    const initialMode = reporting();
    if (!initialBinding || !(initialBinding.session_id === null || typeof initialBinding.session_id === 'string') ||
        !Number.isSafeInteger(initialBinding.binding_version) || initialBinding.binding_version < 0 ||
        !['brief', 'detailed'].includes(initialMode?.mode) || !Number.isSafeInteger(initialMode.revision) ||
        initialMode.revision < 0) throw new Error('Invalid stored state');
    let hasNewEvents = false;
    const subscribers = new Set();
    return {
      transaction(change) {
        db.exec('BEGIN IMMEDIATE');
        hasNewEvents = false;
        let value;
        try {
          value = change();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        if (hasNewEvents) for (const subscriber of subscribers) subscriber();
        return value;
      },
      binding, reporting,
      markKnowledge: id => markKnowledge.run('knowledge:' + id),
      hasKnowledge: id => Boolean(readState.get('knowledge:' + id)),
      setBinding: (value) => writeState.run(JSON.stringify(value), 'binding'),
      setReporting: (value) => writeState.run(JSON.stringify(value), 'reporting'),
      task: (id) => parse(readTask.get(id)),
      taskForRequest: (id) => parse(findTask.get(id)),
      tasks: (session, status, limit) => listTasks.all(session, status ?? null, status ?? null, limit).map(parse),
      activeTasks: () => activeTasks.all().map(parse),
      sessionActiveTasks: (id) => sessionActiveTasks.all(id).map(parse),
      liveSessions: () => liveSessions.all().map((row) => row.session),
      saveTask: (task) => writeTask.run(task.task_id, task.request_id, task.session_id, task.status, task.updated_at, JSON.stringify(task)),
      request: (id) => parse(readRequest.get(id)),
      saveRequest: (id, value) => writeRequest.run(id, Date.now(), Number(Boolean(value.response)), JSON.stringify(value)),
      follower: (id) => parse(readFollower.get(id)),
      saveFollower: (id, value) => writeFollower.run(id, JSON.stringify(value)),
      append(event, nativeSeq, revision) {
        addEvent.run(Date.now(), JSON.stringify({ event, nativeSeq, revision }));
        hasNewEvents = true;
      },
      subscribe(callback) {
        subscribers.add(callback);
        return () => subscribers.delete(callback);
      },
      tail: () => tail.get().seq,
      cursor: () => formatId(tail.get().seq),
      resume(id) {
        if (id === undefined) return tail.get().seq;
        const seq = typeof id === 'string' && /^evt-\d{12,}$/.test(id) ? Number(id.slice(4)) : NaN;
        if (!Number.isSafeInteger(seq) || id !== formatId(seq) || seq < head.get().seq - 1 || seq > tail.get().seq) return null;
        return seq;
      },
      readEvents(seq, limit) {
        if (seq < head.get().seq - 1) return null;
        return events.all(seq, limit).map((row) => ({ seq: row.seq, ...parse(row).event, event_id: formatId(row.seq) }));
      },
      prune(now = Date.now()) {
        const recent = protectRecent.get(now - minimumRetentionMs).seq ?? Infinity;
        pruneEvents.run(Math.min(tail.get().seq - minimumEvents, recent - 1));
        pruneRequests.run(now - minimumRetentionMs);
      },
      close() {
        subscribers.clear();
        try { db.close(); } finally { owner.close(); }
      },
    };
  } catch (error) {
    db?.close();
    owner.close();
    throw error;
  }
}
