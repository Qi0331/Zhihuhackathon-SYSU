"""Opt-in live DSH smoke test. Uses real model requests, never the user's memory archive."""
import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
from time import monotonic
from unittest.mock import patch
from q11_assessment import BASE_CASES, REPORT_CASES, assess_case
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
BOARD = HERE.parents[1] / "local-gateway" / "st7789"
sys.path.insert(0, str(BOARD / "gateway"))

from bridge import Bridge
from personal_memory import PersonalMemory
import q11
from q11 import serve_q11


class ObservedHandler(q11.Handler):
    """Inject faults only at the test listener and count actual POST requests."""

    def do_POST(self):
        memory = self.server.memory
        case = memory.marker.read_text(encoding="ascii")
        self.sample = {"status": "incomplete"}
        memory.current.sample = self.sample
        memory.observations.setdefault(case, []).append(self.sample)
        start = monotonic()
        try:
            if case == "auth":
                del self.headers["Authorization"]
            if case == "busy":
                with memory.lock:
                    return super().dispatch()
            return super().dispatch()
        finally:
            self.sample["ms"] = round((monotonic() - start) * 1000)

    def reply(self, status, value):
        if hasattr(self, "sample"):
            self.sample["status"] = ("hit" if value["matches"] else "empty") if status == 200 else {
                401: "auth", 503: "busy" if value["error"]["code"] == "SERVICE_UNAVAILABLE" else "disabled"
            }.get(status, "error")
        return super().reply(status, value)


class ObservedMemory(PersonalMemory):
    current = threading.local()

    def search_local(self, query):
        sample = self.current.sample
        sample["topics"] = [
            key for key, word in (("weekly", "周报"), ("week", "每周"), ("habit", "习惯"),
                                  ("progress", "进展"), ("risk", "风险"), ("reading", "读书"),
                                  ("code", "代号"), ("tea", "茶"), ("bike", "自行车")) if word in query
        ]
        return super().search_local(query)


async def seed(memory, profile):
    code = "QX-" + secrets.token_hex(5).upper()
    tea = secrets.choice(["白牡丹", "铁观音", "碧螺春", "大红袍"])
    addition = secrets.choice(["桂花", "柠檬片", "薄荷叶", "陈皮"])

    async def discard(message):
        pass

    order = "风险，再写进展" if profile == "A" else "进展，再写风险"
    for fact in (f"我的读书计划代号是{code}", f"我平时喜欢喝{tea}茶，喝茶时喜欢加{addition}",
                 f"我的周报习惯是先列{order}"):
        bridge = Bridge(discard, discard, memory=memory)
        bridge.listening = True
        await bridge.on_moss(json.dumps({"action": "input.transcript.done", "data": {"text": "记住" + fact}}))
        await asyncio.gather(*bridge.memory_tasks)
    for topic, expected in (("读书", code), ("茶", tea), ("茶", addition)):
        if not any(expected in item["text"] for item in memory.execute(("recall", topic))["matches"]):
            raise RuntimeError("Synthetic memory seeding failed")
    target = "risk-first" if profile == "A" else "progress-first"
    return {"project": {"code": hashlib.sha256(code.encode()).hexdigest()},
            "preference": {"tea": tea, "addition": addition},
            **{case: {"order": target} for case in REPORT_CASES}}


async def exercise(args, root, workspace, origin, token, expected, memory, cases, profile):
    memory.marker = root / "case"
    memory.observations = {}
    workspace.mkdir()
    cli = args.desktop_exe.resolve().parent / "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith(
        ("DSH_", "QI_", "DEEPSEEK_", "QIMOSS_", "MOSS_", "OPENAI_", "ANTHROPIC_"))}
    env.update(ELECTRON_RUN_AS_NODE="1", DSH_HOME=str(root / "home"), DSH_TELEMETRY_MODE="DISABLED",
               PNPM_HOME=str(root / "pnpm"), QI_TEST_LIVE_ROOT=str(root),
               QI_TEST_LIVE_WORKSPACE=str(workspace), QI_TEST_CASES=",".join(cases),
               QI_DSH_KNOWLEDGE_MEMORY="q11", QI_Q11_ORIGIN=origin, QI_Q11_TOKEN_FILE=str(token))
    command = [str(args.desktop_exe.resolve()), "--expose-internals", str(cli), "--profile", "qi-live"]
    patch = root / "live.patch.yml"
    model_scope = {"credentials": "qi-live-model"}
    patch.write_text(json.dumps([
        # Browser sessions must create their own grant in the temporary DSH home.
        {"id": "deepseek-account", "isolate": model_scope},
        {"id": "agent-default-model", "config": {"provider": "deepseek-account", "model": "deepseek-flash"}},
        {"id": "session-title-llm", "disabled": True},
        {"id": "api-remotes", "disabled": True},
        {"id": "agent-instructions", "disabled": True},
        {"id": "skill-filesystem", "disabled": True},
        {"insert": [
            {"id": "qi-model-credentials", "name": "@deepseek-ai/dsh-credentials-local", "isolate": model_scope,
             "config": {"path": str(args.credentials.resolve()), "watch": False}},
            {"id": "qi-dsh-plugin", "name": (HERE.parent / "index.js").as_posix()},
            {"id": "qi-live-fixture", "name": (HERE / "fixtures/q11-live.mjs").as_posix()},
        ]},
    ]), encoding="utf-8")
    # DSH resolves the existing credential itself. Never copy it into a test home or environment.
    child = await asyncio.create_subprocess_exec(
        *command, "--from-default-profile", "web", "--patch", str(patch), "--host", "127.0.0.1", "--port", "0",
        "--no-open", env=env, cwd=workspace, creationflags=subprocess.CREATE_NO_WINDOW,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    diagnostics = set()

    async def drain():
        async for line in child.stdout:
            plugin = re.search(rb"@deepseek-ai/dsh-[a-z0-9-]+", line)
            if plugin and b"Package:" in line:
                diagnostics.add(plugin[0].decode())
            for marker in (b"startup failed", b"invalid config", b"401", b"403", b"429", b"ECONNREFUSED",
                           b"ENOTFOUND", b"fetch failed", b"Unauthenticated", b"ETIMEDOUT", b"MODULE_NOT_FOUND"):
                if marker in line:
                    diagnostics.add(marker.decode())

    reader = asyncio.create_task(drain())
    path = root / "observations.json"
    try:
        async with asyncio.timeout(500):
            while child.returncode is None and not path.exists():
                await asyncio.sleep(0.2)
        report = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"phase": "startup", "observations": []}
        report.update(provider="deepseek-account", model="deepseek-flash", archive=profile)
        if report["phase"] != "complete":
            report["diagnostics"] = sorted(diagnostics)
        passed = [assess_case(item, expected, memory.observations.get(item["id"], []))
                  for item in report["observations"]]
        word = "风险" if profile == "A" else "进展"
        report["local"] = {key: any(f"先列{word}" in row["text"] for row in memory.execute(("recall", topic))["matches"])
                           for key, topic in (("keyword", "周报"), ("spoken", "每周小结"), ("habit", "习惯"))}
        report["passed"] = (report["phase"] == "complete" and all(passed) and report["local"]["keyword"]
                            and [item["id"] for item in report["observations"]] == cases)
        return report
    finally:
        if child.returncode is None:
            child.terminate()
        await child.wait()
        await reader


async def run_profile(args, directory, profile, cases):
    token = directory / "q11-token"
    token.write_text(secrets.token_urlsafe(32), encoding="ascii")
    token.chmod(0o600)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = "http://127.0.0.1:" + str(sock.getsockname()[1])
    memory = ObservedMemory(BOARD / "qi-mem", directory / "synthetic.json")
    with memory.owner:
        expected = await seed(memory, profile)
        with patch.object(q11, "Handler", ObservedHandler):
            return await listen(args, directory, origin, token, memory, expected, profile, cases)


async def listen(args, directory, origin, token, memory, expected, profile, cases):
    async with serve_q11(memory, "", {"QI_Q11_TOKEN_FILE": str(token), "QI_Q11_ORIGIN": origin}):
        work = HERE.parent / ".m0-work"
        work.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="live-", dir=work) as home:
            return await exercise(args, Path(home), directory / "workspace", origin, token, expected, memory, cases, profile)


async def run(args):
    groups = {"A": ["missing", "unbound"]} if args.controls_only else {
        "A": BASE_CASES + REPORT_CASES + ["busy"], "B": REPORT_CASES + ["auth"]}
    if args.reports_only:
        groups = {"A": REPORT_CASES, "B": REPORT_CASES}
    if args.faults_only:
        groups = {"A": ["busy"], "B": ["auth"]}
    reports = []
    for profile, cases in groups.items():
        with tempfile.TemporaryDirectory(prefix="qi-live-") as tmp:
            report = await run_profile(args, Path(tmp).resolve(), profile, cases)
        reports.append(report)
        if report["phase"] != "complete":
            break
    output = json.dumps(reports, indent=2)
    if args.report:
        args.report.write_text(output + "\n", encoding="utf-8")
    print(output)
    return 0 if all(report["passed"] for report in reports) else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desktop-exe", type=Path, required=True)
    parser.add_argument("--report", type=Path, help="Write sanitized JSON observations")
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--reports-only", action="store_true", help="Run paired weekly report cases")
    scope.add_argument("--faults-only", action="store_true", help="Only exercise a busy store and failed authentication")
    scope.add_argument("--controls-only", action="store_true", help="Only run the missing fact and unbound controls")
    parser.add_argument("--credentials", type=Path, default=Path.home() / ".dsh" / ".credentials.yaml")
    args = parser.parse_args()
    if not args.credentials.is_file() or not args.desktop_exe.is_file():
        parser.error("DSH desktop executable and existing credentials file required")
    sys.exit(asyncio.run(run(args)))
