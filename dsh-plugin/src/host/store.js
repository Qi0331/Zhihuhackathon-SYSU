import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PluginApiError } from './auth.js';

export const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);
export const VALID_TASK_STATUSES = new Set([
  'accepted',
  'queued',
  'running',
  'waiting_user',
  'completed',
  'failed',
  'cancel_requested',
  'cancelled',
  'unknown',
]);

export function openPluginStore(dbPath, {
  defaultReportingMode = 'brief',
  eventRetentionHours = 24,
  eventMinCapacity = 10000,
} = {}) {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }
  }

  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency (
      key TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      request_id TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      item_id TEXT,
      turn_number INTEGER,
      status TEXT NOT NULL,
      instruction_preview TEXT NOT NULL,
      binding_version_at_submit INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      result_summary TEXT,
      error_summary TEXT,
      cancel_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT UNIQUE NOT NULL,
      occurred_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at);
  `);

  const getMetaStmt = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMetaStmt = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
  const initMetaStmt = db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)');

  initMetaStmt.run('binding_session_id', 'null');
  initMetaStmt.run('binding_version', '0');
  initMetaStmt.run('reporting_mode', JSON.stringify(defaultReportingMode === 'detailed' ? 'detailed' : 'brief'));
  initMetaStmt.run('reporting_revision', '1');
  initMetaStmt.run('runtime_overrides', '{}');
  initMetaStmt.run('earliest_retained_seq', '1');

  function getMetaJson(key, fallback) {
    const row = getMetaStmt.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return fallback;
    }
  }

  function setMetaJson(key, value) {
    setMetaStmt.run(key, JSON.stringify(value));
  }

  const getIdemStmt = db.prepare('SELECT * FROM idempotency WHERE key = ?');
  const putIdemStmt = db.prepare(
    'INSERT OR REPLACE INTO idempotency(key, method, path, body_hash, status, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const countIdemStmt = db.prepare('SELECT COUNT(*) AS n FROM idempotency');
  const pruneIdemStmt = db.prepare('DELETE FROM idempotency WHERE created_at < ?');

  const insertTaskStmt = db.prepare(`
    INSERT INTO tasks (
      task_id, request_id, session_id, item_id, turn_number, status,
      instruction_preview, binding_version_at_submit, created_at, updated_at,
      started_at, result_summary, error_summary, cancel_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getTaskStmt = db.prepare('SELECT * FROM tasks WHERE task_id = ?');
  const getTaskByReqStmt = db.prepare('SELECT * FROM tasks WHERE request_id = ?');
  const getSyncTasksStmt = db.prepare(`
    SELECT * FROM tasks
    WHERE session_id = ? AND (
      status NOT IN ('completed', 'failed', 'cancelled')
      OR task_id IN (
        SELECT task_id FROM tasks
        WHERE session_id = ? AND status IN ('completed', 'failed', 'cancelled')
        ORDER BY created_at DESC LIMIT 50
      )
    )
    ORDER BY created_at DESC
  `);
  const updateTaskStmt = db.prepare(`
    UPDATE tasks SET
      item_id = ?, turn_number = ?, status = ?, updated_at = ?,
      started_at = ?, result_summary = ?, error_summary = ?, cancel_reason = ?
    WHERE task_id = ?
  `);

  const insertEventPlaceholderStmt = db.prepare(
    'INSERT INTO events(event_id, occurred_at, payload_json) VALUES (?, ?, ?)',
  );
  const finalizeEventStmt = db.prepare(
    'UPDATE events SET event_id = ?, payload_json = ? WHERE seq = ?',
  );
  const getEventByIdStmt = db.prepare('SELECT seq FROM events WHERE event_id = ?');
  const getLatestEventStmt = db.prepare('SELECT seq, event_id FROM events ORDER BY seq DESC LIMIT 1');
  const getMinEventStmt = db.prepare('SELECT seq FROM events ORDER BY seq ASC LIMIT 1');
  const countEventsStmt = db.prepare('SELECT COUNT(*) AS n FROM events');
  const replayEventsStmt = db.prepare('SELECT payload_json FROM events WHERE seq > ? ORDER BY seq ASC');
  const pruneEventsStmt = db.prepare(`
    DELETE FROM events
    WHERE seq IN (
      SELECT seq FROM events
      WHERE occurred_at < ?
      ORDER BY seq ASC
      LIMIT ?
    )
  `);

  function rowToTask(row) {
    if (!row) return null;
    return {
      task_id: row.task_id,
      request_id: row.request_id,
      session_id: row.session_id,
      item_id: row.item_id ?? null,
      turn_number: row.turn_number ?? null,
      status: row.status,
      instruction_preview: row.instruction_preview,
      binding_version_at_submit: row.binding_version_at_submit,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...(row.started_at ? { started_at: row.started_at } : {}),
      ...(row.result_summary ? { result_summary: row.result_summary } : {}),
      ...(row.error_summary ? { error_summary: row.error_summary } : {}),
      ...(row.cancel_reason ? { cancel_reason: row.cancel_reason } : {}),
    };
  }

  function toPublicTask(task) {
    if (!task) return null;
    return {
      task_id: task.task_id,
      session_id: task.session_id,
      status: task.status,
      created_at: task.created_at,
      updated_at: task.updated_at,
      ...(task.started_at ? { started_at: task.started_at } : {}),
      ...(task.result_summary ? { result_summary: task.result_summary } : {}),
      ...(task.error_summary ? { error_summary: task.error_summary } : {}),
    };
  }

  let closed = false;

  return {
    getBinding() {
      const sessionId = getMetaJson('binding_session_id', null);
      const version = Number(getMetaJson('binding_version', 0));
      return {
        session_id: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null,
        bound: typeof sessionId === 'string' && sessionId.length > 0,
        binding_version: version,
      };
    },

    bindSession(sessionId, { expectedVersion } = {}) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new PluginApiError(400, 'INVALID_ARGUMENT', 'session_id 必须为非空字符串', false);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.getBinding();
        if (expectedVersion !== undefined && expectedVersion !== current.binding_version) {
          throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '绑定版本已变化，请刷新当前绑定状态后重试', false);
        }
        if (current.session_id === sessionId) {
          db.exec('COMMIT');
          return {
            previous_session_id: current.session_id,
            session_id: sessionId,
            binding_version: current.binding_version,
            bound: true,
            changed: false,
          };
        }
        const nextVersion = current.binding_version + 1;
        setMetaJson('binding_session_id', sessionId);
        setMetaJson('binding_version', nextVersion);
        db.exec('COMMIT');
        return {
          previous_session_id: current.session_id,
          session_id: sessionId,
          binding_version: nextVersion,
          bound: true,
          changed: true,
        };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },

    unbindSession({ expectedVersion } = {}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.getBinding();
        if (expectedVersion !== undefined && expectedVersion !== current.binding_version) {
          throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '绑定版本已变化，请刷新当前绑定状态后重试', false);
        }
        if (!current.bound) {
          db.exec('COMMIT');
          return {
            previous_session_id: null,
            binding_version: current.binding_version,
            bound: false,
            changed: false,
          };
        }
        const nextVersion = current.binding_version + 1;
        setMetaJson('binding_session_id', null);
        setMetaJson('binding_version', nextVersion);
        db.exec('COMMIT');
        return {
          previous_session_id: current.session_id,
          binding_version: nextVersion,
          bound: false,
          changed: true,
        };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },

    getReportingMode() {
      const mode = getMetaJson('reporting_mode', defaultReportingMode);
      const revision = Number(getMetaJson('reporting_revision', 1));
      return {
        mode: mode === 'detailed' ? 'detailed' : 'brief',
        revision,
      };
    },

    setReportingMode(mode) {
      if (mode !== 'brief' && mode !== 'detailed') {
        throw new PluginApiError(400, 'INVALID_ARGUMENT', 'mode 仅允许 brief 或 detailed', false);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.getReportingMode();
        if (current.mode === mode) {
          db.exec('COMMIT');
          return current;
        }
        const nextRevision = current.revision + 1;
        setMetaJson('reporting_mode', mode);
        setMetaJson('reporting_revision', nextRevision);
        db.exec('COMMIT');
        return { mode, revision: nextRevision };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },

    getRuntimeOverrides() {
      const raw = getMetaJson('runtime_overrides', {});
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    },

    setRuntimeOverrides(overrides) {
      setMetaJson('runtime_overrides', overrides);
    },

    checkIdempotency(key, method, path, bodyHash) {
      const row = getIdemStmt.get(key);
      if (!row) return null;
      if (row.method !== method || row.path !== path || row.body_hash !== bodyHash) {
        throw new PluginApiError(409, 'IDEMPOTENCY_CONFLICT', '同一幂等键对应了不同的请求内容', false);
      }
      return {
        status: row.status,
        envelope: JSON.parse(row.response_json),
      };
    },

    saveIdempotency(key, method, path, bodyHash, status, envelope) {
      const now = new Date().toISOString();
      putIdemStmt.run(key, method, path, bodyHash, status, JSON.stringify(envelope), now);
      if ((countIdemStmt.get()?.n ?? 0) > 20000) {
        const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        pruneIdemStmt.run(cutoff);
      }
    },

    createTask(task) {
      insertTaskStmt.run(
        task.task_id,
        task.request_id,
        task.session_id,
        task.item_id ?? null,
        task.turn_number ?? null,
        task.status,
        task.instruction_preview,
        task.binding_version_at_submit,
        task.created_at,
        task.updated_at,
        task.started_at ?? null,
        task.result_summary ?? null,
        task.error_summary ?? null,
        task.cancel_reason ?? null,
      );
      return this.getTask(task.task_id);
    },

    getTask(taskId) {
      return rowToTask(getTaskStmt.get(taskId));
    },

    getTaskByRequestId(requestId) {
      return rowToTask(getTaskByReqStmt.get(requestId));
    },

    updateTask(taskId, patch) {
      const current = this.getTask(taskId);
      if (!current) return null;
      const next = {
        ...current,
        ...patch,
        updated_at: patch.updated_at || new Date().toISOString(),
      };
      updateTaskStmt.run(
        next.item_id ?? null,
        next.turn_number ?? null,
        next.status,
        next.updated_at,
        next.started_at ?? null,
        next.result_summary ?? null,
        next.error_summary ?? null,
        next.cancel_reason ?? null,
        taskId,
      );
      return this.getTask(taskId);
    },

    listTasks({ session_id, status, limit = 50 } = {}) {
      const clauses = [];
      const params = [];
      if (session_id) {
        clauses.push('session_id = ?');
        params.push(session_id);
      }
      if (status) {
        clauses.push('status = ?');
        params.push(status);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      params.push(safeLimit);
      const rows = db
        .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params);
      return rows.map(rowToTask);
    },

    listSyncTasks(sessionId) {
      if (!sessionId) return [];
      return getSyncTasksStmt.all(sessionId, sessionId).map(rowToTask);
    },

    toPublicTask,

    appendEvent(eventInput, { retentionHours = eventRetentionHours, minCapacity = eventMinCapacity } = {}) {
      const occurredAt = eventInput.occurred_at || new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const tempId = `pending-${Date.now()}-${Math.random()}`;
        const info = insertEventPlaceholderStmt.run(tempId, occurredAt, '{}');
        const seq = Number(info.lastInsertRowid);
        const eventId = `evt-${String(seq).padStart(6, '0')}`;
        const fullEvent = {
          event_id: eventId,
          type: eventInput.type,
          occurred_at: occurredAt,
          session_id: eventInput.session_id,
          task_id: eventInput.task_id ?? null,
          level: eventInput.level ?? null,
          notify: Boolean(eventInput.notify),
          summary: typeof eventInput.summary === 'string' ? eventInput.summary : '',
          is_current_binding_at_event: Boolean(eventInput.is_current_binding_at_event),
          binding_version_at_event: Number(eventInput.binding_version_at_event),
          ...(eventInput.binding_version_at_submit !== undefined
            ? { binding_version_at_submit: Number(eventInput.binding_version_at_submit) }
            : {}),
        };
        finalizeEventStmt.run(eventId, JSON.stringify(fullEvent), seq);

        const total = Number(countEventsStmt.get()?.n ?? 0);
        if (total > minCapacity) {
          const excess = total - minCapacity;
          const cutoff = new Date(Date.now() - retentionHours * 3600 * 1000).toISOString();
          pruneEventsStmt.run(cutoff, excess);
          const minRow = getMinEventStmt.get();
          if (minRow) setMetaJson('earliest_retained_seq', Number(minRow.seq));
        }

        db.exec('COMMIT');
        return fullEvent;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },

    getLatestEventId() {
      const row = getLatestEventStmt.get();
      return row ? row.event_id : null;
    },

    replayAfter(lastEventId) {
      if (typeof lastEventId !== 'string' || !lastEventId.trim()) {
        return { status: 'ok', events: [] };
      }
      const trimmed = lastEventId.trim();
      const row = getEventByIdStmt.get(trimmed);
      if (!row) {
        return { status: 'resync_required', events: [] };
      }
      const rows = replayEventsStmt.all(row.seq);
      return {
        status: 'ok',
        events: rows.map((r) => JSON.parse(r.payload_json)),
      };
    },

    /** Test helper to force-prune old events for resync verification. */
    pruneEventsBeforeSeq(minSeqToKeep) {
      db.prepare('DELETE FROM events WHERE seq < ?').run(minSeqToKeep);
      setMetaJson('earliest_retained_seq', minSeqToKeep);
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
