"""Desktop-only discovery. Never fall back to a fixture or legacy token."""
import ctypes
import json
import os
from pathlib import Path
import re
import socket
import struct

from dsh_client import DshClient, DshError
from private_storage import private_file


def listener(port, pid):
    # Windows TCP_TABLE_OWNER_PID_LISTENER, MIB_TCPROW_OWNER_PID
    if os.name != 'nt':
        return False
    size = ctypes.c_ulong()
    query = ctypes.WinDLL('iphlpapi').GetExtendedTcpTable
    for _ in range(3):
        buf = ctypes.create_string_buffer(max(size.value, 4))
        result = query(buf, ctypes.byref(size), False, socket.AF_INET, 3, 0)
        if result == 122:
            continue
        if result:
            return False
        count, = struct.unpack_from('<I', buf)
        return any(addr == 0x0100007f and socket.ntohs(raw & 65535) == port and owner == pid
                   for _, addr, raw, _, _, owner in struct.iter_unpack('<6I', buf.raw[4:4 + 24 * count]))
    return False


def discover(root=None):
    root = root or Path.home() / '.dsh/qi-desktop-v2'
    runtime = json.loads(private_file(root / 'runtime.json').read_text('utf8'))
    workspace = json.loads(private_file(root / 'workspace.json').read_text('utf8'))['id']
    if (not isinstance(runtime, dict) or not isinstance(runtime.get('instance'), str)
            or not runtime['instance'] or runtime['profile'] != 'desktop' or runtime['sync_cursor_field'] != 'event_cursor'
            or not isinstance(workspace, str) or not workspace or runtime['workspace_id'] != workspace
            or not re.fullmatch(r'http://127\.0\.0\.1:[0-9]{1,5}', runtime['origin'])
            or type(runtime['pid']) is not int or not listener(int(runtime['origin'].split(':')[-1]), runtime['pid'])):
        raise ValueError('Desktop identity unavailable')
    token = private_file(root / 'api-token').read_text('ascii').strip()
    if not re.fullmatch('[0-9a-f]{64}', token):
        raise ValueError('Invalid desktop credential')
    return runtime['origin'], token, workspace, runtime['instance']


class DesktopClient(DshClient):
    def __init__(self, reserved):
        origin, token, self.workspace, self.instance = discover()
        super().__init__(origin, token, reserved)

    def endpoint(self):
        try:
            origin, token, workspace, instance = discover()
            if token != self.token or workspace != self.workspace:
                raise ValueError()
            return DshClient(origin, token), instance
        except (ValueError, TypeError, OSError, KeyError):
            raise DshError('DSH_UNAVAILABLE') from None

    def _send(self, method, path, body, key):
        endpoint, instance = self.endpoint()
        if key and instance != self.instance:
            raise DshError('BINDING_VERSION_CONFLICT')
        return endpoint._send(method, path, body, key)
