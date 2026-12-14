"""Protect local Qi data. Never change the ACL of an existing user directory."""
import os
from pathlib import Path
import stat
import sys


class UnsafeStorage(PermissionError):
    def __init__(self):
        super().__init__("小七数据权限不安全或无法验证。请使用独立的私有目录，检查所有者、继承权限和链接。")


if os.name == "nt":
    import ctypes as c
    from ctypes import wintypes as w

    api = c.WinDLL("advapi32", use_last_error=True)
    kernel = c.WinDLL("kernel32", use_last_error=True)
    ptr = c.c_void_p
    kernel.LocalFree.argtypes = [ptr]
    kernel.LocalFree.restype = ptr

    def _sid(address):
        text = w.LPWSTR()
        if not api.ConvertSidToStringSidW(ptr(address), c.byref(text)):
            raise UnsafeStorage()
        try:
            return text.value
        finally:
            kernel.LocalFree(text)

    def _user():
        # GetCurrentProcessToken pseudo-handle, TokenUser. TOKEN_USER begins with a SID pointer.
        size = w.DWORD()
        api.GetTokenInformation(ptr(-4), 1, None, 0, c.byref(size))
        buf = c.create_string_buffer(size.value)
        if not api.GetTokenInformation(ptr(-4), 1, buf, len(buf), c.byref(size)):
            raise UnsafeStorage()
        return _sid(ptr.from_buffer(buf).value)

    def _check_acl(path, directory):
        # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
        owner, acl, descriptor = ptr(), ptr(), ptr()
        if api.GetNamedSecurityInfoW(w.LPWSTR(str(path)), 1, 5, c.byref(owner), None,
                                     c.byref(acl), None, c.byref(descriptor)):
            raise UnsafeStorage()
        try:
            user = _user()
            if not acl.value or not owner.value or _sid(owner.value) != user:
                raise UnsafeStorage()
            # User, SYSTEM, Administrators and OWNER RIGHTS (Python 3.13 mkdir).
            trusted = {user, "S-1-5-18", "S-1-5-32-544", "S-1-3-4"}
            inheritable = False
            count = c.c_ushort.from_address(acl.value + 4).value  # ACL.AceCount
            for i in range(count):
                ace = ptr()
                if not api.GetAce(acl, i, c.byref(ace)):
                    raise UnsafeStorage()
                # Allow only plain ACCESS_ALLOWED_ACE. Reject unknown/conditional grants.
                header = (c.c_ubyte * 4).from_address(ace.value)
                if header[0] != 0 or _sid(ace.value + 8) not in trusted:
                    raise UnsafeStorage()
                if header[1] & 0x07 == 3:  # object + container inherit, not NO_PROPAGATE
                    inheritable = True
            if not count or (directory and not inheritable):
                raise UnsafeStorage()
        finally:
            kernel.LocalFree(descriptor)


def _check(path, directory):
    info = path.lstat()
    if not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
        raise UnsafeStorage()
    if not directory and info.st_nlink != 1:
        raise UnsafeStorage()
    if os.name == "nt":
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise UnsafeStorage()
        _check_acl(path, directory)
    elif info.st_uid != os.geteuid() or (directory and info.st_mode & 0o077):
        raise UnsafeStorage()


def private_directory(path, *, create=True):
    path = Path(path).absolute()
    if create:
        if os.name == "nt" and sys.version_info < (3, 13):
            raise UnsafeStorage()
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
    _check(path, True)
    return path


def private_file(path, *, required=True):
    path = Path(path).absolute()
    private_directory(path.parent, create=not required)
    try:
        _check(path, False)
    except FileNotFoundError:
        if required:
            raise
    return path


def private_archive(path):
    """Verify the archive and existing siblings, including backups and SQLite sidecars."""
    path = private_file(path, required=False)
    prefixes = (os.path.normcase(path.stem + "."), os.path.normcase(path.name + "-"))
    for sibling in path.parent.iterdir():
        if os.path.normcase(sibling.name).startswith(prefixes):
            _check(sibling, False)
    return path


def private_tree(path, *, create=False):
    """Validate a dedicated store before any engine opens or cleans up its files."""
    root = Path(path).absolute()
    try:
        if ".." in root.parts:
            raise UnsafeStorage()
        # Do not resolve through a symlink/junction and then validate its target.
        for parent in reversed(root.parents):
            try:
                info = parent.lstat()
            except FileNotFoundError:
                break
            if not stat.S_ISDIR(info.st_mode) or (
                os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            ):
                raise UnsafeStorage()

        private_directory(root, create=create)
        pending = [root]
        while pending:
            for child in pending.pop().iterdir():
                info = child.lstat()
                is_dir = stat.S_ISDIR(info.st_mode)
                # Chroma may create nested POSIX directories with 0755. A 0700
                # root blocks traversal. Never accept writable foreign entries.
                if os.name != "nt" and is_dir:
                    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                        raise UnsafeStorage()
                else:
                    _check(child, is_dir)
                if is_dir:
                    pending.append(child)
        return root
    except UnsafeStorage:
        raise
    except OSError:
        raise UnsafeStorage() from None
