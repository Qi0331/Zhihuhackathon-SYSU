"""Run the M3 host fixture with a temporary local Qi Mem archive and synthetic ASR."""
import asyncio
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sys
import tempfile

HERE = Path(__file__).resolve().parent
BOARD = HERE.parents[1] / "local-gateway" / "st7789"
sys.path.insert(0, str(BOARD / "gateway"))

from bridge import Bridge
from experiences import ExperienceQueue
from m4_check import check_q11
from personal_memory import PersonalMemory
from q11 import serve_q11
from private_storage import private_archive, private_directory, private_file


@contextmanager
def permission_fixture(protected):
    # Only new canary directories. Neither the daily XiaoQi directory nor its ACL is touched.
    if sys.platform != "win32" or sys.version_info < (3, 13):
        raise SystemExit("Permission probe requires Windows and Python 3.13+")
    base = Path(os.environ["LOCALAPPDATA"])
    name = "qi-access-" + secrets.token_hex(12)
    with ExitStack() as stack:
        for label, mode in (("inherited", 0o777), ("private", 0o700)):
            path = base / (name + "-" + label)
            if protected and label == "inherited":
                # Exercise the production store creation path. The files inherit from this directory.
                private_archive(path / "test-archive.json")
            else:
                path.mkdir(mode=mode)
            stack.callback(path.rmdir)
            if protected:
                private_directory(path, create=False)
            for file in ("test-token", "test-archive.json", "test-archive.experiences.sqlite3",
                         "test-archive.tmp", "test-archive.bak"):
                target = path / file
                with target.open("x", encoding="ascii") as stream:
                    json.dump({"synthetic": secrets.token_hex(16)}, stream)
                stack.callback(target.unlink)
                if protected:
                    private_file(target)
            if protected:
                with tempfile.NamedTemporaryFile(dir=path, delete=False) as replacement:
                    replacement.write(b'{"synthetic":true}')
                os.replace(replacement.name, path / "test-archive.json")
                private_archive(path / "test-archive.json")
        yield name


def knowledge_fixture(stack, probe, model):
    """Real SQLite/WAL, original, Chroma and synthetic side files, outside the DSH profile."""
    if not Path(model).is_dir():
        raise ValueError("Expected a local test embedding model")
    sys.path.insert(0, str(BOARD / "qi-mem"))
    from knowledge_base import KnowledgeBase

    # Ordinary parent with a readable sibling proves the store itself is isolated.
    parent = Path(os.environ["LOCALAPPDATA"]) / (probe + "-knowledge")
    parent.mkdir()
    stack.callback(shutil.rmtree, parent)
    (parent / "control.txt").write_bytes(b"synthetic")
    root = parent / "store"
    kb = KnowledgeBase(root, model_name=model)
    stack.callback(kb.close)
    doc = kb.ingest_bytes("test", "test.txt", b"initial")
    key = doc["document_id"]
    code = secrets.token_hex(12)
    kb.replace_bytes("test", key, "test.txt", code.encode())
    (root / "files" / "test.tmp").write_bytes(b"synthetic")
    (root / "knowledge.sqlite3.bak").write_bytes(b"synthetic")
    vector, = (root / "chroma").glob("*/data_level0.bin")
    for path in (root / "files" / f"{key}-v2.bin", root / "knowledge.sqlite3",
                 root / "knowledge.sqlite3-wal", root / "knowledge.sqlite3-shm",
                 root / "chroma" / "chroma.sqlite3", vector):
        private_file(path)
    if kb.search("test", code)[0]["document_id"] != key:
        raise RuntimeError("Knowledge positive control failed")
    return key + ":" + vector.parent.name


async def exercise_review(queue, child, directory):
    for step, action, state in (("pending", None, "pending"), ("deferred", "defer", "pending"),
                                ("rejected", "reject", "deferred"), ("confirmed", "confirm", "pending")):
        if not await requested(child, directory / step):
            return
        for _ in range(120):
            rows = queue.items(state)
            if rows:
                break
            await asyncio.sleep(0.05)
        if len(rows) != 1 or ("星桥" if step != "confirmed" else "远舟") not in rows[0][1]:
            raise RuntimeError("Expected exactly one attributed proposal at " + step)
        if action:
            revision = "远舟项目由用户确定验收范围，Agent 协助整理清单" if action == "confirm" else None
            queue.decide(rows[0][0], action, revision)
        (directory / (step + "-done")).touch()


async def run(directory, probe, knowledge):
    token = directory / "q11-token"
    token.write_text(secrets.token_urlsafe(32), encoding="ascii")
    token.chmod(0o600)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
    store = directory / "test.json"
    config = {"QI_Q11_TOKEN_FILE": str(token), "QI_Q11_ORIGIN": origin}
    memory = PersonalMemory(BOARD / "qi-mem", store)

    async def discard(message):
        pass

    with memory.owner:
        queue = ExperienceQueue(memory)
        async with serve_q11(memory, "", config, review=queue):
            await check_q11(config)
            bridge = Bridge(discard, discard, memory=memory)
            bridge.listening = True
            await bridge.on_moss(json.dumps({"action": "input.transcript.done", "data": {"text": "我平时喜欢喝乌龙茶"}}))
            await asyncio.gather(*bridge.memory_tasks)
            child = await asyncio.create_subprocess_exec(
                "node", str(HERE / "run-m0.mjs"), "--m3", "--q11", *sys.argv[1:],
                env={**os.environ, "QI_TEST_Q11_FILE": str(token), "QI_TEST_Q11_ORIGIN": origin,
                     "QI_TEST_ACCESS": probe, "QI_TEST_KNOWLEDGE_FILES": knowledge})
            try:
                await exercise_review(queue, child, directory)
            except Exception:
                if child.returncode is None:
                    child.terminate()
                await child.wait()
                raise
            if not await requested(child, directory / "stop"):
                return await child.wait()

    # Leave the listener down until DSH has actually withdrawn the tool.
    if not await requested(child, directory / "resume"):
        return await child.wait()
    reopened = PersonalMemory(BOARD / "qi-mem", store)
    with reopened.owner:
        reopened.execute(("correct", "我平时喜欢喝乌龙茶", "我喜欢红茶"))
        async with serve_q11(reopened, "", config):
            if await requested(child, directory / "forget"):
                reopened.execute(("forget", "我喜欢红茶"))
                (directory / "forgotten").touch()
            return await child.wait()


async def requested(child, marker):
    while child.returncode is None and not marker.exists():
        await asyncio.sleep(0.05)
    return marker.exists()


if __name__ == "__main__":
    with ExitStack() as stack:
        tmp = stack.enter_context(tempfile.TemporaryDirectory())
        protected = "--check-protected" in sys.argv
        if protected and "--check-permissions" in sys.argv:
            raise SystemExit("Choose either the default ACL comparison or the protected store probe")
        check = protected or "--check-permissions" in sys.argv
        probe = stack.enter_context(permission_fixture(protected)) if check else ""
        model = os.environ.get("QI_TEST_KNOWLEDGE_MODEL")
        knowledge = knowledge_fixture(stack, probe, model) if protected and model else ""
        sys.exit(asyncio.run(run(Path(tmp), probe, knowledge)))
