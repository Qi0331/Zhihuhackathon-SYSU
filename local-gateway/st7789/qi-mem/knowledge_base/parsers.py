"""个人资料的轻量文本解析；位置来自原文件页或段落，不推断页码。"""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path


MAX_BYTES = 5 * 1024 * 1024
MAX_TEXT_CHARS = 2_000_000
MEDIA_TYPES = {
    ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


@dataclass(frozen=True)
class SourceSpan:
    start_char: int
    end_char: int
    page: int | None = None
    paragraph: int | None = None
    section: str | None = None


@dataclass(frozen=True)
class ParsedDocument:
    filename: str
    media_type: str
    text: str
    spans: tuple[SourceSpan, ...]


def _assemble(filename: str, media_type: str, sections: list[tuple[str, int | None, int | None, str | None]]) -> ParsedDocument:
    pieces: list[str] = []
    spans: list[SourceSpan] = []
    offset = 0
    for value, page, paragraph, heading in sections:
        if not value.strip():
            continue
        if pieces:
            pieces.append("\n")
            offset += 1
        start = offset
        pieces.append(value)
        offset += len(value)
        if offset > MAX_TEXT_CHARS:
            raise ValueError("资料解析出的文字超过限制")
        spans.append(SourceSpan(start, offset, page, paragraph, heading))
    if not spans:
        raise ValueError("资料没有可定位的文字；扫描 PDF 需要 OCR，当前不支持")
    return ParsedDocument(filename, media_type, "".join(pieces), tuple(spans))


def parse_document(filename: str, data: bytes) -> ParsedDocument:
    """解析 TXT、Markdown、文本型 PDF、DOCX，返回可复核位置。"""

    name = Path(filename).name
    media_type = MEDIA_TYPES.get(Path(name).suffix.lower())
    if not name or media_type is None:
        raise ValueError("当前仅支持 TXT、Markdown、文本型 PDF 与 DOCX")
    if not data or len(data) > MAX_BYTES:
        raise ValueError("资料为空或超过 5 MB 限制")
    if media_type.startswith("text/"):
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError("文本资料必须使用 UTF-8 编码") from exc
        if not text.strip() or "\x00" in text or len(text) > MAX_TEXT_CHARS:
            raise ValueError("资料没有可检索的文本或文字过长")
        return ParsedDocument(name, media_type, text, (SourceSpan(0, len(text)),))
    if media_type == "application/pdf":
        try:
            from pypdf import PdfReader
        except ImportError as exc:
            raise RuntimeError("读取 PDF 需要安装可选依赖 pypdf") from exc
        try:
            reader = PdfReader(BytesIO(data), strict=True)
            if reader.is_encrypted:
                raise ValueError("当前不支持加密 PDF")
            sections = [(page.extract_text() or "", number, None, None)
                        for number, page in enumerate(reader.pages, start=1)]
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError("PDF 解析失败或不是文本型 PDF") from exc
        return _assemble(name, media_type, sections)
    try:
        from docx import Document
    except ImportError as exc:
        raise RuntimeError("读取 DOCX 需要安装可选依赖 python-docx") from exc
    try:
        document = Document(BytesIO(data))
        sections = []
        heading: str | None = None
        for number, paragraph in enumerate(document.paragraphs, start=1):
            value = paragraph.text
            if paragraph.style and paragraph.style.name.lower().startswith("heading") and value.strip():
                heading = value.strip()
            sections.append((value, None, number, heading))
    except Exception as exc:
        raise ValueError("DOCX 解析失败或不包含可读正文") from exc
    return _assemble(name, media_type, sections)
