"""Local knowledge management and trusted DSH identity for the isolated preview."""
import hmac
import os
from pathlib import Path
import re

from dsh_client import DshClient
from private_storage import private_file


def management_token(env=os.environ, device_token=""):
    """No implicit trust in browser headers, other services or the loopback interface."""
    try:
        path = Path(env["QI_KNOWLEDGE_ADMIN_FILE"])
        if not path.is_absolute():
            return None
        token = private_file(path).read_text(encoding="ascii").strip()
        reserved = [device_token, *(env.get(k, "").strip() for k in
                    ("QI_DSH_API_TOKEN", "QIMOSS_DEVICE_TOKEN", "MOSS_API_KEY", "DEEPSEEK_API_KEY"))]
        if env.get("QI_Q11_TOKEN_FILE"):
            reserved.append(private_file(env["QI_Q11_TOKEN_FILE"]).read_text(encoding="ascii").strip())
        if re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token) and token not in reserved:
            return token
    except (OSError, ValueError, KeyError):
        pass
    return None


def authenticated(headers, token):
    values = headers.get_all("Authorization", [])
    return bool(token and len(values) == 1 and hmac.compare_digest(
        values[0].encode("latin-1"), ("Bearer " + token).encode("ascii")))


class Host:
    """An independent DSH control credential per profile. Rotation invalidates grants."""

    def __init__(self, client):
        self.client = client
        self.key = hmac.digest(client.token.encode(), b"qi/knowledge/scope-preview", "sha256")
        self.id = hmac.digest(self.key, b"host", "sha256").hex()

    def list(self):
        rows = self.client.workspaces()["items"]
        if not isinstance(rows, list):
            raise ValueError
        choices = {}
        for row in rows:
            key = row["workspace_id"]
            if (not isinstance(key, str) or not key.strip() or key != key.strip() or "\0" in key
                    or key in choices or not isinstance(row["title"], str)):
                raise ValueError
            choices[key] = row["title"]
        return choices


def configured_host(env=os.environ, device_token=""):
    if env.get("QI_KNOWLEDGE_SPACES", "1") == "1":
        try:
            return Host(DshClient(env["QI_DSH_ORIGIN"], env["QI_DSH_API_TOKEN"],
                                 [device_token, env.get("MOSS_API_KEY"), env.get("DEEPSEEK_API_KEY")]))
        except (ValueError, KeyError):
            pass
    return None


class StaleEdit(Exception):
    pass


class HostUnavailable(Exception):
    pass


def snapshot(kb, owner, host):
    choices = None
    if host:
        try:
            choices = host.list()
        except Exception:
            pass
    state = kb.management_snapshot(owner)
    state.update(host_id=host.id if host else None, workspaces=choices)
    return state


def change(kb, owner, host, body):
    from knowledge_base import Workspace, RevisionConflict
    action = body.get("action")
    fields = {"create": {"name"}, "rename": {"space_id", "name"}, "delete": {"space_id"},
              "add": {"space_id", "document_id"}, "remove": {"space_id", "document_id"},
              "grants": {"host_id", "workspace_id", "space_ids"}}
    if (not isinstance(action, str) or action not in fields or type(body.get("revision")) is not int
            or set(body) != fields[action] | {"revision", "action"}):
        raise ValueError
    policy = kb.spaces
    opts = {"expected_revision": body["revision"]}
    try:
        if action == "grants":
            target = Workspace(body["host_id"], body["workspace_id"])
            ids = body["space_ids"]
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                raise ValueError
            # Even offline or after profile rotation, allow removal of existing grants only.
            old = {r["space_id"] for r in policy.snapshot(owner)["grants"]
                   if (r["host_id"], r["workspace_id"]) == (target.host_id, target.workspace_id)}
            if set(ids) - old:
                if not host or host.id != target.host_id:
                    raise PermissionError
                try:
                    choices = host.list()
                except Exception:
                    raise HostUnavailable from None
                if target.workspace_id not in choices:
                    raise PermissionError
            policy.set_grants(owner, target, set(ids), **opts)
        else:
            operation = {"create": policy.create, "rename": policy.rename, "delete": policy.delete,
                         "add": policy.add_member, "remove": policy.remove_member}[action]
            result = operation(owner, **{k: body[k] for k in fields[action]}, **opts)
            if action == "create":
                return {"space_id": result}
    except RevisionConflict:
        raise StaleEdit from None
    return {"saved": True}
