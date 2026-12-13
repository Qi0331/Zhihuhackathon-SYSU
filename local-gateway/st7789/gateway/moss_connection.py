"""MOSS WebSocket handshake only. Never replay a session or a tool call."""
import asyncio
from contextlib import asynccontextmanager
from datetime import timezone
from email.utils import parsedate_to_datetime
import json
import logging
from math import ceil
import random
import re
import time

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

ENDPOINT = 'wss://api.mosi.cn/v1/realtime?model=moss-live-1.0'
LOG = logging.getLogger('xiaoqi-moss')
CODES = {'rate_limit_error', 'rate_limit_exceeded', 'concurrency_limit_exceeded'}


def retry_seconds(value):
    if not value:
        return None
    try:
        value = value.strip()
        if re.fullmatch(r'[0-9]{1,10}', value):
            return int(value)
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        return max(0, ceil(date.timestamp() - time.time()))
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def diagnostic(response):
    # Never forward arbitrary headers, error messages, request URLs or response bodies.
    info = {'error': f'http_{response.status_code}'}
    headers = response.headers
    for value in headers.get_all('Retry-After'):
        seconds = retry_seconds(value)
        if seconds is not None:
            info['retry_after_seconds'] = max(seconds, info.get('retry_after_seconds', 0))
    for value in headers.get_all('X-Request-Id'):
        if re.fullmatch(r'(?:req[-_])?[a-fA-F0-9-]{8,64}', value):
            info['request_id'] = value
            break
    try:
        body = response.body
        if body and len(body) <= 16384:
            error = json.loads(body)['error']
            for field in ('code', 'type'):
                code = error.get(field)
                if isinstance(code, str) and code in CODES:
                    info['error_code'] = code
                    break
    except (ValueError, TypeError, AttributeError, KeyError, RecursionError):
        pass
    return info


class MossRejected(Exception):
    def __init__(self, info):
        self.info = info
        self.status = int(info['error'][5:])
        if self.status == 429:
            code = info.get('error_code')
            if code == 'concurrency_limit_exceeded':
                reason = '并发连接超限，请先关闭其他会话'
            elif code in CODES:
                reason = '请求过于频繁'
            else:
                reason = '暂时无法建立连接，请检查并发会话及服务容量'
            self.hint = f"MOSS HTTP 429，{reason}。请在 {info['wait_seconds']} 秒后重试。"
        else:
            self.hint = f'MOSS HTTP {self.status}，请检查凭证、账户或服务状态。'
        super().__init__(self.hint)


class MossConnector:
    """One instance per gateway. Keep the cooldown across device reconnections."""
    def __init__(self):
        self.until = 0
        self.failures = 0
        self.last = {}
        self.rejections = []

    async def open(self, key, *, device=None, **options):
        self.rejections.clear()
        started = time.monotonic()
        if self.until > started:
            raise MossRejected(dict(self.last, wait_seconds=ceil(self.until - started)))
        for attempt in range(1, 4):
            try:
                # Reserve time for attach/session/media before the board's 10 s hello deadline.
                timeout = 15 if device is None else max(.1, 6 - (time.monotonic() - started))
                ws = await connect(ENDPOINT, additional_headers={'Authorization': 'Bearer ' + key},
                                   compression=None, open_timeout=timeout, **options)
            except InvalidStatus as exc:
                info = diagnostic(exc.response)
                info['attempts'] = attempt
                if exc.response.status_code != 429:
                    raise MossRejected(info) from None
                self.failures += 1
                delay = max(info.get('retry_after_seconds', 0),
                            min(30, 2 ** min(self.failures - 1, 5)) + random.uniform(0, .25))
                self.until = time.monotonic() + delay
                self.last = dict(info, wait_seconds=ceil(delay))
                self.rejections.append(self.last)
                LOG.warning('MOSS handshake %s', self.last)
                budget = 5 if device is not None else 10
                if attempt == 3 or self.until - started > budget:
                    raise MossRejected(self.last) from None
                if device is None:
                    await asyncio.sleep(delay)
                else:
                    try:
                        await asyncio.wait_for(device.wait_closed(), delay)
                    except TimeoutError:
                        continue
                    raise ConnectionAbortedError('Device disconnected during backoff') from None
            else:
                self.failures = 0
                self.until = 0
                return ws

    @asynccontextmanager
    async def session(self, key, **options):
        ws = await self.open(key, **options)
        try:
            yield ws
        finally:
            await ws.close()
