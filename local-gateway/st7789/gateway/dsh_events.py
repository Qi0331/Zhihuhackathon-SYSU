"""One SSE reader per plugin profile, independent of the device/voice connection."""
import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from time import monotonic
from uuid import uuid4

import aiohttp
from websockets.exceptions import ConnectionClosed

from dsh_client import DshError
from dsh_tools import identifier, version
from report_policy import MODES, TERMINAL, owner, question

LOG = logging.getLogger('xiaoqi-moss')
MANDATORY = TERMINAL | {'task.needs_user'}


class Resync(ValueError):
    pass


def cursor(value):
    if not isinstance(value, str) or not re.fullmatch('[!-~]+', value):
        raise Resync()
    return value


def decode(frame):
    fields = {}
    data = []
    for line in frame:
        field, _, value = line.partition(':')
        value = value.removeprefix(' ')
        if field == 'data':
            data.append(value)
        elif field in ('event', 'id'):
            fields[field] = value
    if not data:
        return
    try:
        event = json.loads('\n'.join(data))
    except (ValueError, RecursionError):
        raise Resync() from None
    if (not isinstance(event, dict) or fields.get('event') != 'qi.dsh.event'
            or cursor(fields.get('id')) != event.get('event_id')
            or event.get('type') == 'stream.resync_required'
            or not identifier(event.get('type')) or not identifier(event.get('session_id'))
            or (event.get('task_id') is not None and not identifier(event['task_id']))
            or not version(event.get('binding_version_at_event'))
            or type(event.get('is_current_binding_at_event')) is not bool
            or type(event.get('notify')) is not bool
            or event.get('level') not in (None, 'L0', 'L1', 'L2')
            or not isinstance(event.get('summary'), str) or not 0 < len(event['summary'].strip())
            or len(event['summary']) > 2000):
        raise Resync()
    return event


@asynccontextmanager
async def event_stream(client, after):
    origin = client.url.geturl().rstrip('/')
    headers = {'Accept': 'text/event-stream', 'Authorization': 'Bearer ' + client.token,
               'X-Request-ID': str(uuid4()), 'Last-Event-ID': cursor(after)}
    timeout = aiohttp.ClientTimeout(total=None, connect=6, sock_read=45)
    async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as session:
        async with session.get(origin + '/api/qi/v1/dsh/events', headers=headers, allow_redirects=False) as response:
            if response.status != 200 or response.content_type != 'text/event-stream':
                raise DshError('DSH_UNAVAILABLE')
            yield response.content


async def events(client, after):
    async with event_stream(client, after) as stream:
        frame, size = [], 0
        async for raw in stream:
            size += len(raw)
            if size > 65536:
                raise Resync()
            if raw in (b'\n', b'\r\n'):
                event = decode(frame)
                if event:
                    yield event
                frame, size = [], 0
            elif not raw.startswith(b':'):
                frame.append(raw.decode('utf-8').rstrip('\r\n'))


def eligible(event):
    return event['is_current_binding_at_event'] and (
        event['type'] in MANDATORY or event['level'] == 'L2'
        or (event['level'] == 'L1' and event['notify']))


class Outbox:
    trace = staticmethod(lambda stage, key: None)

    def __init__(self, file, policy='off'):
        self.policy = policy
        self.extended = policy in MODES
        self.retry_at = {}
        self.scheduling = self.extended or policy in ('targeted', 'interrupt')
        self.db = sqlite3.connect(file, timeout=0.5)
        self.db.row_factory = sqlite3.Row
        try:
            self._initialize()
            with self.db:
                self.db.execute("""UPDATE reports SET stage='uncertain' WHERE summary IS NOT NULL
                                   AND stage IN ('sent','accepted','audio')""")
            if self.counts().get('uncertain'):
                LOG.warning('Workflow playback uncertain; verify tasks before replay')
        except sqlite3.Error:
            self.close()
            raise

    def _initialize(self):
        self.db.executescript("""
            PRAGMA locking_mode=EXCLUSIVE;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS checkpoint (singleton INTEGER PRIMARY KEY, cursor TEXT);
            CREATE TABLE IF NOT EXISTS reports (
                id TEXT PRIMARY KEY, session TEXT, version INTEGER, task TEXT, kind TEXT,
                level TEXT, summary TEXT, stage TEXT, attempts INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS by_stage ON reports(stage);
            CREATE INDEX IF NOT EXISTS by_owner ON reports(session,version,task);
            BEGIN IMMEDIATE;
            COMMIT;
        """)

    def close(self):
        self.db.close()

    def cursor(self):
        row = self.db.execute('SELECT cursor FROM checkpoint').fetchone()
        return row[0] if row else None

    def sync(self, data, reset=False):
        caps = data.get('capabilities', {})
        if (not isinstance(caps, dict) or caps.get('api_version') != '1.0'
                or not isinstance(caps.get('events'), dict) or caps['events'].get('sse') is not True):
            raise DshError('CAPABILITY_UNAVAILABLE')
        latest = cursor(data.get('event_cursor'))
        if reset or self.cursor() is None:
            with self.db:
                self.db.execute('INSERT OR REPLACE INTO checkpoint VALUES(1,?)', (latest,))

    def enqueue(self, event):
        if self.cursor() == event['event_id']:
            return False
        speak = eligible(event)
        with self.db:
            # The unique ID and checkpoint commit together. A duplicate cannot move the cursor back.
            added = self.db.execute('INSERT OR IGNORE INTO reports VALUES(?,?,?,?,?,?,?,?,0)', (
                event['event_id'], event['session_id'], event['binding_version_at_event'], event.get('task_id'),
                event['type'], event.get('level'), event['summary'] if speak else None,
                'pending' if speak else 'filtered')).rowcount
            if added and speak and self.scheduling and event.get('task_id'):
                self.db.execute("""UPDATE reports SET stage='obsolete',summary=NULL WHERE stage='pending'
                    AND session=? AND version=? AND task=? AND level='L1' AND id<>?
                    AND kind NOT IN ('task.completed','task.failed','task.cancelled','task.needs_user')""",
                    (event['session_id'], event['binding_version_at_event'], event['task_id'], event['event_id']))
                if self.extended and event['type'] in TERMINAL:
                    self.db.execute("""UPDATE reports SET stage='obsolete',summary=NULL WHERE stage='pending'
                        AND session=? AND version=? AND task=? AND (kind='task.needs_user' OR level='L2') AND id<>?""",
                        (event['session_id'], event['binding_version_at_event'], event['task_id'], event['event_id']))
            if added:
                self.db.execute('INSERT OR REPLACE INTO checkpoint VALUES(1,?)', (event['event_id'],))
        return bool(added)

    def terminal(self, owner, pending=False):
        return self.db.execute("""SELECT * FROM reports WHERE session=? AND version=? AND task=?
            AND kind IN ('task.completed','task.failed','task.cancelled')
            AND stage NOT IN ('obsolete','filtered') AND (?=0 OR stage='pending') LIMIT 1""",
            (*owner, int(pending))).fetchone()

    def question(self, who):
        return self.db.execute("""SELECT stage FROM reports WHERE session=? AND version=? AND task=?
            AND (kind='task.needs_user' OR level='L2') AND stage NOT IN ('obsolete','filtered')
            ORDER BY rowid DESC LIMIT 1""", who).fetchone()

    def retryable(self, key):
        return self.db.execute('SELECT attempts<2 FROM reports WHERE id=?', (key,)).fetchone()[0]

    def pending(self):
        if self.extended:
            now = monotonic()
            self.retry_at = {k: t for k, t in self.retry_at.items() if t > now}
            rows = self.db.execute("""SELECT * FROM reports WHERE stage='pending' ORDER BY CASE
                WHEN kind IN ('task.completed','task.failed','task.cancelled') THEN 1
                WHEN kind='task.needs_user' OR level='L2' THEN 0
                ELSE 2 END, rowid""")
            return next((row for row in rows if row['id'] not in self.retry_at), None)
        return self.db.execute("SELECT * FROM reports WHERE stage='pending' ORDER BY rowid LIMIT 1").fetchone()

    def attempt(self, key):
        with self.db:
            self.db.execute("UPDATE reports SET attempts=attempts+1 WHERE id=?", (key,))

    def mark(self, key, stage):
        with self.db:
            keep = self.scheduling and stage not in ('played', 'obsolete')
            self.db.execute('UPDATE reports SET stage=?,summary=CASE WHEN ? THEN summary END WHERE id=?',
                            (stage, keep, key))
        if stage in ('uncertain', 'interrupted') and keep:
            LOG.warning('Incomplete workflow playback; check current task status')

    def counts(self):
        return dict(self.db.execute('SELECT stage, count(*) FROM reports GROUP BY stage'))


class Reports:
    def __init__(self, tools, outbox, stream=events):
        self.tools, self.outbox, self.stream = tools, outbox, stream
        self.ready = asyncio.Event()
        self.wake = asyncio.Event()
        self.output = None

    async def listen(self):
        sync, reset, delay = True, False, .5
        while True:
            try:
                if sync:
                    snapshot = await self.tools.http('GET', '/sync')
                    self.outbox.sync(snapshot, reset)
                    if self.output:
                        await self.output.changed(snapshot.get('binding_version'))
                    self.ready.set()
                    self.wake.set()
                    sync = False
                async for event in self.stream(self.tools.client, self.outbox.cursor()):
                    self.outbox.trace('sse', event['event_id'])
                    if self.outbox.enqueue(event):
                        self.outbox.trace('queued_' + event['type'], event['event_id'])
                        if self.output and event['type'] in ('session.bound', 'session.unbound'):
                            await self.output.changed(event['binding_version_at_event'])
                        if self.output and self.output.control and event['type'] in MANDATORY - {'task.needs_user'}:
                            await self.output.resolved(event.get('task_id'))
                        self.wake.set()
                    delay = .5
            except ValueError:
                sync = reset = True
                self.ready.clear()
                LOG.warning('DSH event stream requires a new snapshot')
            except sqlite3.Error:
                LOG.warning('DSH checkpoint unavailable, retaining previous cursor')
            except (aiohttp.ClientError, OSError, DshError, ConnectionClosed):
                LOG.warning('DSH stream unavailable, retaining checkpoint')
            await asyncio.sleep(delay)
            delay = min(15, delay * 2)

    async def prepare(self, item, output):
        sid, v = item['session'], item['version']
        expected = dict(bound=True, session_id=sid, binding_version=v)
        if await self.tools.binding() != expected:
            return None
        session = await self.tools.session(sid)
        text = item['summary']
        if question(item):
            if item['task']:
                task = await self.tools.read('qi_get_task', {'task_id': item['task']})
                if self.outbox.extended and task['status'] == 'unknown':
                    raise DshError('DSH_UNAVAILABLE')
                if task['status'] != 'waiting_user':
                    return None
            elif self.outbox.extended and type(session.get('pending_input')) is not bool:
                raise DshError('DSH_UNAVAILABLE')
            elif session.get('pending_input') is not True:
                return None
            if output.control:
                return await output.control.question(expected, item['task'], text)
        return text, None

    async def deliver(self, output, item, entry=None):
        turn = output.bridge.speech_turn if self.outbox.extended else None
        self.outbox.trace('prepare', item['id'])
        try:
            prepared = await self.prepare(item, output)
        except DshError as exc:
            if exc.code not in ('SESSION_NOT_FOUND', 'TASK_NOT_FOUND', 'PERMISSION_DENIED',
                                'TASK_NOT_IN_CURRENT_SESSION', 'BINDING_VERSION_CONFLICT'):
                if self.outbox.extended and question(item):
                    self.outbox.retry_at[item['id']] = monotonic() + 1
                    self.outbox.trace('retry_question', item['id'])
                    LOG.warning('Pending input not verified; keeping question for retry')
                    return
                raise
            prepared = None
        if not prepared:
            self.outbox.mark(item['id'], 'obsolete')
            self.outbox.trace('obsolete', item['id'])
            return
        text, prompt = prepared
        binding = await self.tools.binding()
        if binding['session_id'] != item['session'] or binding['binding_version'] != item['version']:
            self.outbox.mark(item['id'], 'obsolete')
            return
        if output is not self.output or (self.outbox.scheduling and not self.ready.is_set()):
            return
        if self.outbox.extended:
            def current():
                return (self.ready.is_set() and self.output is output and turn == output.bridge.speech_turn
                        and output.submit.version in (None, item['version'])
                        and output.policy.matches(item['id'], entry))
            if not current():
                return
            if entry:
                await output.policy.stop(item['id'], entry, current)
                return
            await output.speak(text, item['version'], item['id'], prompt, guard=current,
                               progress=owner(item) if self.progress(item) else None)
            return
        if self.outbox.scheduling:
            if not self.outbox.db.execute("SELECT 1 FROM reports WHERE id=? AND stage='pending'",
                                          (item['id'],)).fetchone():
                return
        if entry:
            if output.submit.candidate() is not entry:
                return
            if self.outbox.policy == 'targeted':
                self.outbox.trace('decide_cancel', item['id'])
                await output.submit.cancel(entry)
                return
        elif not output.idle():
            return
        self.outbox.attempt(item['id'])
        self.outbox.trace('dispatch', item['id'])
        if entry:
            await output.speak(text, item['version'], item['id'], prompt, replace=entry)
        else:
            await output.speak(text, item['version'], item['id'], prompt)

    @staticmethod
    def progress(item):
        return item['task'] and item['level'] == 'L1' and item['kind'] not in MANDATORY

    async def dispatch(self, output):
        self.output = output
        playback = None
        if self.outbox.scheduling:
            output.submit.wake = self.wake.set
        try:
            while True:
                self.wake.clear()
                try:
                    if playback and playback.done():
                        finished, playback = playback, None
                        finished.result()
                    if self.outbox.scheduling and (not self.outbox.extended or self.ready.is_set()):
                        await output.submit.flush()
                    item = entry = None
                    if self.ready.is_set():
                        if self.outbox.extended:
                            item, entry = output.policy.plan()
                        elif self.outbox.scheduling and (entry := output.submit.candidate()):
                            item = self.outbox.terminal(entry.owner, pending=True)
                        elif output.idle():
                            item = self.outbox.pending()
                except (DshError, TimeoutError, sqlite3.Error):
                    await asyncio.sleep(.5)
                    continue
                if item and (not playback or entry):
                    try:
                        # Only L1 can itself be superseded while waiting for a receipt.
                        if self.outbox.extended and not entry and self.progress(item):
                            playback = asyncio.create_task(self.deliver(output, item))
                            playback.add_done_callback(lambda _: self.wake.set())
                            continue
                        await self.deliver(output, item, entry)
                        if output.idle() and (not self.outbox.extended or
                                              output.submit.version in (None, item['version'])):
                            continue
                    except (DshError, TimeoutError, sqlite3.Error):
                        await asyncio.sleep(.5)
                try:
                    await asyncio.wait_for(self.wake.wait(), .25)
                except TimeoutError:
                    pass
        finally:
            if self.output is output:
                self.output = None
            output.close()
            if playback:
                playback.cancel()
                await asyncio.gather(playback, return_exceptions=True)


@asynccontextmanager
async def reporting(tools, directory=None):
    base = directory or Path(os.getenv('LOCALAPPDATA', Path.home())) / 'XiaoQi' / 'reports'
    client = tools.client
    scope = json.dumps([client.url.geturl(), client.token, sorted(tools.allowed)])
    try:
        base.mkdir(parents=True, exist_ok=True, mode=0o700)
        store = Outbox(base / (sha256(scope.encode()).hexdigest() + '.sqlite'),
                       policy=os.getenv('QI_VOICE_SCHEDULING', 'off'))
    except (sqlite3.Error, OSError):
        LOG.warning('DSH reports disabled: check local store and exclusive ownership')
        yield None
        return
    service = Reports(tools, store)
    listener = asyncio.create_task(service.listen())
    try:
        yield service
    finally:
        listener.cancel()
        await asyncio.gather(listener, return_exceptions=True)
        store.close()
