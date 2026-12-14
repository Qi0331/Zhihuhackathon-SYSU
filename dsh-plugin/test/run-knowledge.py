"""Opt-in K2/K3 smoke: disposable desktop profile, offline fixture model, real Chroma."""
import asyncio
import base64
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
BOARD = HERE.parents[1] / "local-gateway" / "st7789"
sys.path[:0] = [str(BOARD / "gateway"), str(BOARD / "qi-mem"), str(BOARD.parent)]
from knowledge_access import configured_host
from knowledge_base import KnowledgeBase
from local_api import create_local_api
from private_storage import private_directory, private_file
from q11 import serve_q11
from workbench.server import Handler, ThreadingHTTPServer


async def wait_for(path, proc):
    async with asyncio.timeout(90):
        while not path.exists():
            if proc.returncode is not None:
                raise RuntimeError("DSH fixture exited before " + path.name)
            await asyncio.sleep(0.1)
    return json.loads(path.read_text(encoding="utf-8"))


async def run(root, kb):
    token = root / "q11-token"
    token.write_text(secrets.token_hex(32), encoding="ascii")
    token.chmod(0o600)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
    codes = [secrets.token_hex(8), secrets.token_hex(8)]
    admin = secrets.token_hex(32)
    proc = await asyncio.create_subprocess_exec(
        "node", str(HERE / "run-m0.mjs"), "--m3", "--q11", "--spaces", *sys.argv[1:],
        env={**os.environ, "QI_TEST_Q11_FILE": str(token), "QI_TEST_Q11_ORIGIN": origin, "QI_TEST_SPACES": "1"})
    try:
        ready = await wait_for(root / "workspaces", proc)
        control = private_file(root / "host/api-token").read_text(encoding="ascii").strip()
        env = dict(QI_Q11_ORIGIN=origin, QI_Q11_TOKEN_FILE=str(token), QI_KNOWLEDGE_SPACES="1",
                   QI_DSH_ORIGIN=ready["origin"], QI_DSH_API_TOKEN=control)
        host = configured_host(env)
        with (create_local_api(kb, None, port=0, admin_token=admin, host=host) as api,
              ThreadingHTTPServer(("127.0.0.1", 0), Handler) as proxy):
            proxy.space_port = api.server_port
            proxy.admin_token = admin
            for server in (api, proxy):
                threading.Thread(target=server.serve_forever, daemon=True).start()

            def call(body=None, path="/spaces"):
                conn = http.client.HTTPConnection("127.0.0.1", proxy.server_port, timeout=15)
                try:
                    conn.request("POST" if body else "GET", "/api/space/api/knowledge" + path,
                                 json.dumps(body) if body else None, {"Content-Type": "application/json",
                                 "X-Qi-Workbench": "1", "Authorization": "Bearer " + admin})
                    response = conn.getresponse()
                    if response.status not in (200, 201):
                        raise RuntimeError("Management HTTP " + str(response.status))
                    return json.load(response)
                finally:
                    conn.close()

            def edit(action, **fields):
                return call(dict(action=action, revision=call()["revision"], **fields))

            try:
                for code, workspace_id in zip(codes, ready["ids"], strict=True):
                    if workspace_id not in call()["workspaces"]:
                        raise RuntimeError("Missing trusted workspace")
                    data = ("# 同步\n同步批次代号 " + code).encode()
                    doc = call(dict(filename="接口说明.md", data_base64=base64.b64encode(data).decode()), "")
                    space = edit("create", name="项目")["space_id"]
                    edit("add", space_id=space, document_id=doc["document_id"])
                    edit("grants", host_id=host.id, workspace_id=workspace_id, space_ids=[space])
                async with serve_q11(None, "", env, knowledge=kb):
                    tmp = root / "grant.tmp"
                    tmp.write_text(json.dumps(codes), encoding="ascii")
                    tmp.rename(root / "granted")
                    await wait_for(root / "revoke", proc)
                    edit("grants", host_id=host.id, workspace_id=ready["ids"][1], space_ids=[])
                    return await asyncio.wait_for(proc.wait(), 45)
            finally:
                proxy.shutdown()
                api.shutdown()
    finally:
        if proc.returncode is None:
            proc.terminate()
            await proc.wait()


if __name__ == "__main__":
    model = os.getenv("QI_TEST_KNOWLEDGE_MODEL")
    if not model or not Path(model).is_dir():
        raise SystemExit("Set QI_TEST_KNOWLEDGE_MODEL to a local model directory")
    with tempfile.TemporaryDirectory() as tmp:
        root = private_directory(Path(tmp) / "profile")
        kb = KnowledgeBase(root / "db", model_name=model)
        try:
            sys.exit(asyncio.run(run(root, kb)))
        finally:
            kb.close()
