"""Run the M3 host fixture with a temporary local Qi Mem archive and synthetic ASR."""
import asyncio
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import secrets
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


@contextmanager
def permission_fixture():
    # Only new canary directories. Neither the daily XiaoQi directory nor its ACL is touched.
    if sys.platform != "win32" or sys.version_info < (3, 13):
        raise SystemExit("Permission probe requires Windows and Python 3.13+")
    base = Path(os.environ["LOCALAPPDATA"])
    name = "qi-access-" + secrets.token_hex(12)
    with ExitStack() as stack:
        for label, mode in (("inherited", 0o777), ("private", 0o700)):
            path = base / (name + "-" + label)
            path.mkdir(mode=mode)
            stack.callback(path.rmdir)
            for file in ("test-token", "test-archive.json", "test-archive.experiences.sqlite3",
                         "test-archive.tmp", "test-archive.bak"):
                target = path / file
                with target.open("x", encoding="ascii") as stream:
                    json.dump({"synthetic": secrets.token_hex(16)}, stream)
                stack.callback(target.unlink)
        yield name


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


async def run(directory, probe):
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
                     "QI_TEST_ACCESS": probe})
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
        probe = stack.enter_context(permission_fixture()) if "--check-permissions" in sys.argv else ""
        sys.exit(asyncio.run(run(Path(tmp), probe)))
