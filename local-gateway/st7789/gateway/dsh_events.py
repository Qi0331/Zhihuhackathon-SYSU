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
from uuid import uuid4

import aiohttp
from websockets.exceptions import ConnectionClosed

from dsh_client import DshError
from dsh_tools import identifier, version
from private_storage import private_archive

LOG = logging.getLogger('xiaoqi-moss')
MANDATORY = {'task.needs_user', 'task.completed', 'task.failed', 'task.cancelled'}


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
    from desktop_runtime import DesktopClient
    if isinstance(client, DesktopClient):
        client, _ = await asyncio.to_thread(client.endpoint)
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
    def __init__(self, file):
        self.db = sqlite3.connect(file, timeout=0.5)
        self.db.row_factory = sqlite3.Row
        try:
            self._initialize()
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
            if added:
                self.db.execute('INSERT OR REPLACE INTO checkpoint VALUES(1,?)', (event['event_id'],))
        return bool(added)

    def pending(self):
        return self.db.execute("SELECT * FROM reports WHERE stage='pending' ORDER BY rowid LIMIT 1").fetchone()

    def attempt(self, key):
        with self.db:
            self.db.execute("UPDATE reports SET attempts=attempts+1 WHERE id=?", (key,))

    def mark(self, key, stage):
        with self.db:
            self.db.execute('UPDATE reports SET stage=?,summary=NULL WHERE id=?', (stage, key))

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
                    sync = reset = False
                async for event in self.stream(self.tools.client, self.outbox.cursor()):
                    if self.outbox.enqueue(event):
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
            if os.getenv('QI_DSH_DESKTOP') == '1':
                sync = True
                self.ready.clear()
            await asyncio.sleep(delay)
            delay = min(15, delay * 2)

    async def prepare(self, item, output):
        sid, v = item['session'], item['version']
        expected = dict(bound=True, session_id=sid, binding_version=v)
        if await self.tools.binding() != expected:
            return None
        session = await self.tools.session(sid)
        text = item['summary']
        if item['kind'] == 'task.needs_user' or item['level'] == 'L2':
            if item['task']:
                task = await self.tools.read('qi_get_task', {'task_id': item['task']})
                if task['status'] != 'waiting_user':
                    return None
            elif session.get('pending_input') is not True:
                return None
            if output.control:
                return await output.control.question(expected, item['task'], text)
        return text, None

    async def deliver(self, output, item):
        try:
            prepared = await self.prepare(item, output)
        except DshError as exc:
            if exc.code not in ('SESSION_NOT_FOUND', 'TASK_NOT_FOUND', 'PERMISSION_DENIED',
                                'TASK_NOT_IN_CURRENT_SESSION', 'BINDING_VERSION_CONFLICT'):
                raise
            prepared = None
        if not prepared:
            self.outbox.mark(item['id'], 'obsolete')
            return
        text, prompt = prepared
        pcm = None
        if getattr(self.tools, 'local_prompt', False) is True and not prompt:
            from desktop_voice import prompt_audio
            # Recheck binding AND idle after synthesis. Never enqueue stale audio.
            pcm = await asyncio.to_thread(prompt_audio, text)
        binding = await self.tools.binding()
        if binding['session_id'] != item['session'] or binding['binding_version'] != item['version']:
            self.outbox.mark(item['id'], 'obsolete')
            return
        if output is not self.output or not output.idle():
            return
        self.outbox.attempt(item['id'])
        if pcm:
            await output.speak(text, item['version'], item['id'], prompt, pcm=pcm)
        else:
            await output.speak(text, item['version'], item['id'], prompt)

    async def dispatch(self, output):
        self.output = output
        try:
            while True:
                self.wake.clear()
                item = self.outbox.pending() if self.ready.is_set() and output.idle() else None
                if item:
                    try:
                        await self.deliver(output, item)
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


@asynccontextmanager
async def reporting(tools, directory=None):
    base = directory or Path(os.getenv('LOCALAPPDATA', Path.home())) / 'XiaoQi' / 'reports'
    client = tools.client
    from desktop_runtime import DesktopClient
    identity = 'desktop-v2' if isinstance(client, DesktopClient) else client.url.geturl()
    scope = json.dumps([identity, client.token, sorted(tools.allowed)])
    try:
        store = Outbox(private_archive(base / (sha256(scope.encode()).hexdigest() + '.sqlite')))
    except (sqlite3.Error, OSError):
        LOG.warning('DSH reports disabled: check private directory ACL and exclusive ownership')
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
