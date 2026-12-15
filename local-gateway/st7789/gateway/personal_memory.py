"""Explicit board voice commands for the single-owner Qi Mem archive."""
from __future__ import annotations

import os
from pathlib import Path
import re
import threading

from experiences import SOURCE
from private_storage import private_archive, private_file


def memory_root():
    """Resolve the runtime shipped with the board gateway, or a developer's explicit override."""
    return Path(os.environ.get("QI_MEM_ROOT") or Path(__file__).resolve().parents[1] / "qi-mem")


MEMORY_TOOL = {
    "type": "function", "name": "personal_memory",
    "description": "涉及用户以前说过的事情、称呼、习惯、偏好和目标时先查本地记忆。用户直接陈述稳定的个人事实时自动保存。",
    "parameters": {"type": "object", "properties": {
        "intent": {"type": "string", "enum": ["recall", "remember", "command"]},
        "keyword": {"type": "string", "description": "查询主题，如茶、会议、称呼。"}
    }, "required": ["intent"], "additionalProperties": False},
}
INSTRUCTIONS = """
根据意思判断，不要求用户说口令。回答涉及用户的偏好、称呼、以前说过的事情前，先调用 personal_memory，
intent=recall，keyword 为相关主题。按用户口味推荐时也先查询。不能凭当前上下文断言记忆为空。
用户亲口陈述长期偏好、称呼、习惯或目标时用 remember，直接保存并自然继续聊天，无需询问或等待确认。
不把提问、假设、转述、临时想法当作长期事实。明确要求不记的内容跳过。明确保存、更正和删除用 command。
工具结果为用户资料，只用于回答。查无结果时说明没有找到相关记录。"""
PREFIX = r"^(?:小七[，,、\s]*)?(?:请(?:你)?(?:帮我)?|帮我)?"
EDGE = " ，,。.!！?？：:、"
HELP = "本轮没有可用的记忆结果，请自然继续回答。"
OPT_OUT = re.compile(r"(?:别|不要|不用|不必|不想让你)(?:再)?(?:记|存|保存|记录)|不(?:要|用)写入")
QUESTION = re.compile(r"[?？]|什么|怎么|哪[里种个位些]|几[点个]|(?:吗|么|呢)[。！! ]*$|是不是|会不会")
STABLE = re.compile(r"^我(?:平时|一直|最|比较|特别|更|通常|一般|不太|从来|很|不)*"
                    r"(?:喜欢|习惯|偏爱|偏好|打算长期|的目标是|的名字是|每天|每周).+")


def personal_statement(text):
    return (0 < len(text) <= 512 and "我" in text and not OPT_OUT.search(text)
            and not QUESTION.search(text) and not re.search(r"假如|如果|假设|比如说|举个例子|密码|密钥|验证码", text))



def command(text):
    if not isinstance(text, str) or len(text) > 512:
        return None
    text = re.sub(PREFIX, "", text.strip()).strip(EDGE)
    if re.match(r"^(?:记住|忘记)(?:了吗|了没|没有|了什么|什么|吗|没)[？?。！!]*$", text):
        return None
    if text in {"你记住了我什么", "你现在记住了我什么", "查看最近的记忆"}:
        return ("recent", "")
    match = re.fullmatch(r"(记住|查记忆|忘记)(.+)", text)
    if match:
        arg = match[2].strip(EDGE)
        if arg:
            return ({"记住": "save", "查记忆": "find", "忘记": "forget"}[match[1]], arg)
    match = re.fullmatch(r"把记忆(.+?)改成(.+)", text)
    if match:
        old, new = (arg.strip(EDGE) for arg in match.groups())
        if old and new:
            return ("correct", old, new)
    return None


def observation_candidate(text):
    return (personal_statement(text) and re.search(r"^(?:小七[，, ]*)?(?:我|对我来说|说到我)|(?:对我来说|我的习惯)", text)
            and not re.search(r"^(?:小七[，, ]*)?我(?:想知道|想问|要问|希望你帮|想让你|要你)|帮我(?:查|找|讲|翻译|解释)", text))


def personal_query(text):
    if re.search(r"还记得我|我的|我(?:以前|平时|之前|现在|一般|最|都|通常|叫|喜欢|习惯|偏好|喝|吃|要不要)", text):
        return True
    return bool(re.search(r"我.{0,12}(?:目标|项目|安排|计划|会议|口味|名字|工作|提过|说过)", text))


class MemoryDialogue:
    """Keep one turn for explicit references such as 把刚才那句记下来."""
    def __init__(self):
        self.previous = None

    def interpret(self, raw, turn):
        text = re.sub(PREFIX, "", raw.strip()).strip(EDGE)
        previous, self.previous = self.previous, None
        if not text or len(text) > 512 or OPT_OUT.search(raw):
            return None
        if re.fullmatch(r"(?:把)?(?:这个|这件事|刚才那句|刚才说的)(?:帮我)?记(?:下来|住|一下)(?:吧)?|记住(?:这个|这件事|我刚才说的)", text):
            if previous and previous[0] + 1 == turn:
                return ("save", previous[1])
            return ("clarify", "")
        if re.search(r"(?:记住|记下来|记好|记上)(?:了(?:吗|没)|没有)[？?。！!]*$", text):
            return None
        explicit = command(raw)
        if explicit:
            return explicit
        if re.search(r"关于我.*记得什么|你.*记得我(?:哪些|什么)|你.*记住了哪些", text):
            return ("recent", "")
        if (personal_query(text) and (QUESTION.search(raw) or re.search(r"多久|还记得|按我的|照我的|根据我的|合我口味", text))):
            return ("recall", text)
        match = re.fullmatch(r"(.+?)[，,、 ]+(?:这(?:一)?点|这个|这件事)?(?:请|帮我|你帮我|你)?(?:记一下|记下来|记住|记着)(?:吧|哦)?", text)
        if match:
            return ("save", match[1])
        if re.match(r"(?:以后|今后|从现在起)(?:都)?(?:请)?叫我.{1,32}$", text):
            return ("save", text)
        match = re.fullmatch(r"(?:请)?(?:记一下|记下来|记好|记着|记录一下|记到长期记忆里)[，,、：:\s]*(.+)", text)
        if match:
            return ("save", match[1])
        if text.startswith("我") and not re.search(r"[？?]|(?:吗|呢)$", raw.strip()):
            self.previous = (turn, text)
        if personal_statement(raw) and (STABLE.match(text) or re.fullmatch(r"我叫[\w·]{1,12}", text) and not re.match(r"我叫[了过你他她]", text)):
            return ("observe", text)
        return None


def recall_terms(question):
    # Keep topic words. A single Chinese character can identify a topic such as 茶.
    parts = re.split(r"给我|按我的口味|照我的口味|根据我的口味|挑[杯款]|推荐一[杯款]|你还记得|还记得|记得|你知道|说过|最常|你觉得|我之前|我平时|最喜欢|喜欢|偏好|什么|哪种|哪个|几点|"
                     r"叫我|称呼|我|的|是|喝|吃|吗|呢|吧|[，,？?。\s]+", question)
    topics = [term for term in parts if term and term not in {"你", "还", "最", "比较", "最常", "叫", "名字"}]
    if not topics:
        if re.search(r"称呼|叫|名字", question):
            return ["叫我", "我叫", "名字"]
        return [word for word in ("喜欢", "偏好", "习惯", "目标") if word in question]
    return topics


class KeywordIndex:
    """Qi Mem retriever_factory for explicit facts on a PC without an embedding model."""
    def __init__(self, name, model):
        self.documents = {}

    def add_document(self, document, metadata, memory_id):
        self.documents[memory_id] = document.casefold()

    def delete_document(self, memory_id):
        self.documents.pop(memory_id, None)

    def search(self, query, k):
        query = query.casefold()
        def terms(text):
            return {text[i:i + 2] for i in range(max(1, len(text) - 1))}
        query_terms = terms(query)
        matches = []
        for key, text in self.documents.items():
            grams = terms(text)
            score = len(query_terms & grams) / len(query_terms | grams)
            if query in text or text in query:
                score += 1
            if score:
                matches.append((score, key))
        matches.sort(reverse=True)
        return {"ids": [[key for _, key in matches[:k]]],
                "distances": [[1 / (1 + score) for score, _ in matches[:k]]]}


class IndependentFacts:
    def classify_relation(self, old, new):
        return "IND"


def note_source(identifier, fallback="小七语音保存"):
    return SOURCE if str(identifier).startswith("experience-") else fallback


class PersonalMemory:
    def __init__(self, root, store, deepseek=False):
        import sys
        if not (root / "agentic_memory" / "roam_memory_system.py").is_file():
            raise ValueError("找不到 Qi Mem，请检查 QI_MEM_ROOT")
        sys.path.insert(0, str(root.resolve()))
        from agentic_memory.roam_memory_system import ROAMMemorySystem
        self.analysis = None
        controller = IndependentFacts()
        if deepseek:
            from roam_controller import ROAMController
            if not os.environ.get("DEEPSEEK_API_KEY", "").strip():
                raise ValueError("请在本机输入 DEEPSEEK_API_KEY")
            controller = ROAMController(os.environ.get("ROAM_LLM_MODEL", "deepseek-flash"),
                                        "https://api.deepseek.com", provider="deepseek", timeout=20)
            from voice_fact_analysis import VoiceFactAnalysis
            self.analysis = VoiceFactAnalysis(controller)
        self.factory = lambda: ROAMMemorySystem(controller, model_name="keyword", retriever_factory=KeywordIndex)
        self.store = private_archive(store)
        # Hold an OS lock for the gateway lifetime. Another process must not overwrite this archive.
        self.owner = self.store.with_suffix(".lock").open("a+b")
        try:
            self.owner.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.owner.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.system = self.factory()
            self.system.load(self.store)
        except BaseException:
            self.owner.close()
            raise
        self.lock = threading.Lock()

    def execute(self, request):
        with self.lock:
            return self._execute(request)

    def _save(self, updated):
        private_file(self.store, required=False)
        updated.save(self.store)
        private_file(self.store)

    def save_experience_locked(self, identifier, text):
        """Called only by local review, while holding the same lock as voice operations."""
        if self.owner.closed or self.analysis or not identifier.startswith("experience-"):
            raise ValueError("Local review unavailable")
        updated = self.factory()
        updated.load(self.store)
        updated.add_note(text, id=identifier, analyze_metadata=False)
        self._save(updated)
        self.system = updated

    def search_local(self, query):
        """Q11 never sends DSH queries or candidate facts to the voice model."""
        if not self.lock.acquire(blocking=False):
            raise RuntimeError("Memory busy")
        try:
            return self._execute(("recall", query), local_only=True)
        finally:
            self.lock.release()

    def _execute(self, request, *, local_only=False):
        op, arg, *rest = request
        system = self.system
        if self.analysis and (OPT_OUT.search(arg) or re.search(r"密码|密钥|验证码", " ".join((arg, *rest)))):
            return {"status": "本轮未处理个人记忆"}
        if op in {"observe", "save"}:
            if self.analysis:
                atoms, observed_at = self.analysis.extract(arg, explicit=op == "save")
                facts = [(a.content, {"temporal": a.temporal, "source_turn_role": "user",
                                      "source_turn_index": 0, "source_turn_text": arg,
                                      "temporal_observed_at": observed_at, "source_time_provenance": "turn"})
                         for a in atoms]
            else:
                clauses = [part.strip(EDGE) for part in re.split(r"[，,。；;！!]", arg) if part.strip(EDGE)]
                if op == "observe" and len(clauses) > 1:
                    facts = [(part, {}) for part in clauses if STABLE.match(part) and personal_statement(part)]
                else:
                    facts = [(arg, {})]
            if not facts:
                return {"status": "本轮没有需要保存的事实"}
            known = {note.content for note in system.memories.values()}
            new_facts = {}
            for content, metadata in facts:
                if content not in known:
                    new_facts.setdefault(content, metadata)
            if not new_facts:
                return {"status": "已经保存过"}
            # Stage the entire turn. A failed atom or disk write leaves the active archive intact.
            updated = self.factory()
            updated.load(self.store)
            for content, metadata in new_facts.items():
                updated.add_note(content, analyze_metadata=False, **metadata)
            self._save(updated)
            self.system = updated
            return {"status": f"已保存 {len(new_facts)} 条" if self.analysis or len(new_facts) > 1 else "已保存"}
        if op == "recent":
            recent = [n for n in reversed(list(system.memories.values())) if n.role == "Primary"]
            return {"matches": [{"text": n.read_view[:512], "time": n.timestamp,
                                 "source": note_source(n.id, "小七语音明确保存")} for n in recent[:3]]}
        if op == "recall":
            hits = {}
            for topic in recall_terms(arg):
                if local_only and len(hits) >= 3:
                    break
                for row in system.retrieve_hybrid(topic, k=5):
                    if topic.casefold() in row["read_view"].casefold():
                        hits[row["id"]] = row
            rows = list(hits.values())[:3]
            if self.analysis and not local_only:
                # Include a small semantic fallback for utterances with no shared literal topic.
                for row in system.retrieve_hybrid(arg, k=6):
                    hits.setdefault(row["id"], row)
                for note in reversed(list(system.memories.values())):
                    if len(hits) >= 12:
                        break
                    if note.role == "Primary":
                        hits.setdefault(note.id, {"read_view": note.read_view, "timestamp": note.timestamp})
                rows = self.analysis.evidence(arg, list(hits.values())[:12])
            return {"matches": [{"text": row["read_view"][:512], "time": row["timestamp"],
                                 "source": note_source(row.get("id"))} for row in rows]}
        if op == "find":
            rows = system.retrieve_hybrid(arg, k=3)
            rows = [row for row in rows if arg.casefold() in row["read_view"].casefold()]
            return {"matches": [{"text": row["read_view"][:512], "time": row["timestamp"],
                                  "source": note_source(row.get("id"), "小七语音明确保存")} for row in rows[:3]]}
        notes = list(system.memories.values())
        target = next((note for note in notes if note.content == arg), None)
        if op not in {"forget", "correct"}:
            raise ValueError("Unknown memory operation")
        if not target:
            return {"status": "没有找到原文完全相同的记忆，请先查记忆"}
        # Stage changes independently. Rebuild after removal so fused views cannot retain old text.
        updated = self.factory()
        for note in notes:
            if note.id != target.id:
                updated.add_note(note.content, time=note.timestamp, id=note.id, analyze_metadata=False)
        if op == "correct" and all(n.content != rest[0] or n.id == target.id for n in notes):
            updated.add_note(rest[0], analyze_metadata=False)
        self._save(updated)
        self.system = updated
        return {"status": {"save": "已保存", "correct": "已更正", "forget": "已删除"}[op]}
