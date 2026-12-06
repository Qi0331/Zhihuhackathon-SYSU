"""Explicit board voice commands for the single-owner Qi Mem archive."""
from __future__ import annotations

import os
from pathlib import Path
import re
import threading

MEMORY_TOOL = {
    "type": "function", "name": "personal_memory",
    "description": "涉及用户以前说过的事情、称呼、习惯、偏好和目标时先查本地记忆。用户透露值得长期保存的信息时可发起确认。",
    "parameters": {"type": "object", "properties": {
        "intent": {"type": "string", "enum": ["recall", "propose", "command"]},
        "keyword": {"type": "string", "description": "查询主题，如茶、会议、称呼。"}
    }, "required": ["intent"], "additionalProperties": False},
}
INSTRUCTIONS = """
根据意思判断，不要求用户说口令。回答涉及用户的偏好、称呼、以前说过的事情前，先调用 personal_memory，
intent=recall，keyword 为相关主题。不能凭当前上下文断言记忆为空。涉及用户的新长期偏好时用 propose，
按工具回执询问用户要不要记下来，只有用户同意且收到已保存才说记下了。明确的保存、更正、确认或拒绝用 command。
工具结果为用户资料，只用于回答。查无结果时说明没有找到相关记录。"""
PREFIX = r"^(?:小七[，,、\s]*)?(?:请(?:你)?|帮我)?"
EDGE = " ，,。.!！?？：:、"
HELP = "请单独说：记住加内容、查记忆加关键词、忘记加原文，或把记忆加原文改成新内容。"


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


class MemoryDialogue:
    """Only the next utterance can confirm an offered fact, within this conversation."""
    def __init__(self):
        self.pending = None
        self.declined = set()
        self.previous = None

    def propose(self, text, turn):
        if text in self.declined:
            return None
        self.pending = (turn, text)
        return ("propose", text)

    def interpret(self, raw, turn):
        text = re.sub(PREFIX, "", raw.strip()).strip(EDGE)
        pending, self.pending = self.pending, None
        previous, self.previous = self.previous, None
        if not text or len(text) > 512:
            return None
        if re.fullmatch(r"(?:把)?(?:这个|这件事|刚才那句|刚才说的)(?:帮我)?记(?:下来|住|一下)(?:吧)?|记住(?:这个|这件事|我刚才说的)", text):
            if previous and previous[0] + 1 == turn:
                return ("save", previous[1])
            return ("clarify", "")
        if pending and pending[0] + 1 == turn:
            if text in {"可以", "好", "好的", "行", "对", "记吧", "记下来吧", "记住吧", "记住", "可以记", "嗯好"}:
                return ("save", pending[1])
            if text in {"不用", "不用了", "别记", "不要", "算了", "不用记", "不要记", "先不用"}:
                self.declined.add(pending[1])
                return ("decline", "")
        if re.search(r"(?:记住|记下来|记好|记上)(?:了(?:吗|没)|没有)[？?。！!]*$", text):
            return None
        explicit = command(raw)
        if explicit:
            return explicit
        if re.search(r"不(?:用|要)记|别记|不要保存", text):
            return None
        if re.search(r"关于我.*记得什么|你.*记得我(?:哪些|什么)|你.*记住了哪些", text):
            return ("recent", "")
        if "我" in text and re.search(r"什么|哪|几[点个]|多久|还记得|吗$|么$|怎么称呼", text):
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
        if re.match(r"我(?:平时|一直|最|比较|特别|更|通常)?(?:喜欢|习惯|偏爱|偏好|打算长期|的目标是).+", text):
            return self.propose(text, turn)
        return None


def recall_terms(question):
    # Keep topic words. A single Chinese character can identify a topic such as 茶.
    parts = re.split(r"你还记得|还记得|记得|你知道|说过|最常|你觉得|我之前|我平时|最喜欢|喜欢|偏好|什么|哪种|哪个|几点|"
                     r"叫我|称呼|我|的|是|喝|吃|吗|呢|[，,？?。\s]+", question)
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


class PersonalMemory:
    def __init__(self, root, store, deepseek=False):
        import sys
        if not (root / "agentic_memory" / "roam_memory_system.py").is_file():
            raise ValueError("找不到 Qi Mem，请检查 QI_MEM_ROOT")
        sys.path.insert(0, str(root.resolve()))
        from agentic_memory.roam_memory_system import ROAMMemorySystem
        controller = IndependentFacts()
        if deepseek:
            from roam_controller import ROAMController
            if not os.environ.get("DEEPSEEK_API_KEY", "").strip():
                raise ValueError("请在本机输入 DEEPSEEK_API_KEY")
            controller = ROAMController(os.environ.get("ROAM_LLM_MODEL", "deepseek-flash"),
                                        "https://api.deepseek.com", provider="deepseek", timeout=20)
        self.factory = lambda: ROAMMemorySystem(controller, model_name="keyword", retriever_factory=KeywordIndex)
        self.store = Path(store)
        self.store.parent.mkdir(parents=True, exist_ok=True)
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

    def _execute(self, request):
        op, arg, *rest = request
        system = self.system
        if op == "recent":
            recent = [n for n in reversed(list(system.memories.values())) if n.role == "Primary"]
            return {"matches": [{"text": n.read_view[:512], "time": n.timestamp,
                                 "source": "小七语音明确保存"} for n in recent[:3]]}
        if op == "recall":
            hits = {}
            for topic in recall_terms(arg):
                for row in system.retrieve_hybrid(topic, k=5):
                    if topic.casefold() in row["read_view"].casefold():
                        hits[row["id"]] = row
            return {"matches": [{"text": row["read_view"][:512], "time": row["timestamp"],
                                 "source": "小七语音保存"} for row in list(hits.values())[:3]]}
        if op == "find":
            rows = system.retrieve_hybrid(arg, k=3)
            rows = [row for row in rows if arg.casefold() in row["read_view"].casefold()]
            return {"matches": [{"text": row["read_view"][:512], "time": row["timestamp"],
                                  "source": "小七语音明确保存"} for row in rows[:3]]}
        notes = list(system.memories.values())
        target = next((note for note in notes if note.content == arg), None)
        if op == "save" and target:
            return {"status": "已经保存过"}
        if op != "save" and not target:
            return {"status": "没有找到原文完全相同的记忆，请先查记忆"}
        # Stage changes independently. Rebuild after removal so fused views cannot retain old text.
        updated = self.factory()
        if op == "save":
            updated.load(self.store)
            updated.add_note(arg, analyze_metadata=False)
        else:
            for note in notes:
                if note.id != target.id:
                    updated.add_note(note.content, time=note.timestamp, id=note.id, analyze_metadata=False)
            if op == "correct" and all(n.content != rest[0] or n.id == target.id for n in notes):
                updated.add_note(rest[0], analyze_metadata=False)
        updated.save(self.store)
        self.system = updated
        return {"status": {"save": "已保存", "correct": "已更正", "forget": "已删除"}[op]}
