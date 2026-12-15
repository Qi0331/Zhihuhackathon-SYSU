"""Loopback-only V1.0.2 transport. No proxies, redirects or implicit retries."""
import asyncio
import http.client
from ipaddress import ip_address
import json
import re
from urllib.parse import urlsplit
from uuid import uuid4

ERRORS = set("""
INVALID_ARGUMENT AUTH_REQUIRED LOCAL_ONLY SESSION_NOT_FOUND WORKSPACE_NOT_FOUND TASK_NOT_FOUND
BINDING_VERSION_CONFLICT NO_BOUND_SESSION TASK_NOT_IN_CURRENT_SESSION IDEMPOTENCY_CONFLICT
TASK_TERMINAL STEER_UNSAFE CANCEL_UNSAFE CAPABILITY_UNAVAILABLE DSH_UNAVAILABLE INTERNAL_ERROR
INTERACTION_STALE INTERACTION_UNAVAILABLE
""".split())


class DshError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class DshClient:
    def __init__(self, origin, token, reserved=()):
        url = urlsplit(origin)
        if (not re.fullmatch(r'https?://(?:[0-9.]+|\[::1\]):[0-9]{1,5}/?', origin)
                or not url.port or not ip_address(url.hostname).is_loopback
                or not re.fullmatch(r'[!-~]{1,4096}', token) or token in reserved):
            raise ValueError('Invalid DSH loopback origin or dedicated token')
        self.url = url
        self.token = token

    def _send(self, method, path, body, key):
        connection = http.client.HTTPSConnection if self.url.scheme == 'https' else http.client.HTTPConnection
        conn = connection(self.url.hostname, self.url.port, timeout=5)
        trace = str(uuid4())
        headers = {'Authorization': 'Bearer ' + self.token, 'X-Request-ID': trace,
                   'Content-Type': 'application/json'}
        if key:
            headers['Idempotency-Key'] = key
        try:
            conn.request(method, '/api/qi/v1/dsh' + path, body, headers)
            response = conn.getresponse()
            raw = response.read(1048577)
            if len(raw) > 1048576:
                raise ValueError()
            envelope = json.loads(raw)
            if not isinstance(envelope, dict) or envelope.get('request_id') != trace:
                raise ValueError()
            if response.status == 200 and 'error' not in envelope and isinstance(envelope.get('data'), dict):
                return envelope['data']
            error = envelope.get('error')
            if (400 <= response.status < 600 and 'data' not in envelope and isinstance(error, dict)
                    and isinstance(error.get('code'), str) and error['code'] in ERRORS):
                raise DshError(error['code'])
            raise ValueError()
        finally:
            conn.close()

    def workspaces(self):
        """Blocking read for the local management HTTP worker only."""
        return self._send("GET", "/workspaces", None, None)

    async def request(self, method, path, body=None, key=None):
        raw = None if body is None else json.dumps(body, ensure_ascii=False).encode()
        if raw and len(raw) > 65536:
            raise DshError('INVALID_ARGUMENT')
        try:
            async with asyncio.timeout(6):
                return await asyncio.to_thread(self._send, method, path, raw, key)
        except (ValueError, RecursionError, http.client.HTTPException, OSError):
            raise DshError('OUTCOME_UNKNOWN' if key else 'DSH_UNAVAILABLE') from None
