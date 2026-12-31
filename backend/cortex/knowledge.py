"""Explicitly selected project sources. Never serve chunks from changed files."""
import hashlib
import io
import json
import math
import os
import re
import stat
import subprocess
import sys
import zipfile
from pathlib import Path
from urllib.parse import urlencode

import httpx

from . import artifacts, config, files, projects
from .source_errors import SourceError
from .workbooks import open_workbook, sheet_rows

FORMATS = {".md", ".txt", ".csv", ".json", ".pdf", ".docx", ".xlsx"}
MAX_CHUNKS = 200


class KnowledgeError(ValueError):
    pass


def _validate(path):
    if Path(path).suffix.lower() not in FORMATS or artifacts._path(path) != path:
        raise KnowledgeError("请选择支持的项目文件")


def _stamp(info):
    return f"{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def _current(key, path):
    try:
        with artifacts._parent(key, path) as (fd, name):
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            return _stamp(info) if stat.S_ISREG(info.st_mode) else None
    except (OSError, artifacts.ArchiveError):
        return None


def _matches_source(db, key, path, saved, current):
    # Older indexes contain just the stat fields. Newly indexed sources also
    # carry a digest so a permissions/ownership change needn't invalidate them.
    stamp, _, digest = saved.partition("|")
    if current == stamp:
        return True
    if not current or not digest or stamp.rsplit(":", 1)[0] != current.rsplit(":", 1)[0]:
        return False
    try:
        with artifacts._parent(key, path) as (fd, name):
            data, info = artifacts._read(fd, name)
    except (OSError, artifacts.ArchiveError):
        return False
    if _stamp(info) != current or hashlib.sha256(data).hexdigest() != digest or _current(key, path) != current:
        return False
    db.execute("UPDATE project_docs SET stamp=? WHERE project=? AND path=? AND stamp=?",
               (current + "|" + digest, key, path, saved))
    return True


def _pages(data, ext):
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data))
        if len(reader.pages) > 300:
            raise KnowledgeError("PDF 超过 300 页，请拆分后添加")
        pages = {}
        scans = []
        total = 0
        for i, page in enumerate(reader.pages, 1):
            text = page.extract_text().strip()
            total += len(text)
            if total > MAX_CHUNKS * 720:
                raise KnowledgeError("文档过长，请拆分后添加")
            pages[i] = text
            if not text and page.get("/Contents") is not None:
                scans.append(i)
        if scans:
            if len(scans) > 30:
                raise KnowledgeError("扫描页超过 30 页，请拆分后添加")
            try:
                proc = subprocess.run(
                    [sys.executable, str(Path(__file__).with_name("pdf_ocr.py")), json.dumps(scans)],
                    input=data, capture_output=True, timeout=90, check=True,
                )
                for number, text in json.loads(proc.stdout).items():
                    pages[int(number)] = text
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                raise KnowledgeError("扫描页识别失败或超时，请检查 OCR 环境或拆分 PDF") from exc
        yield from pages.items()
    elif ext == ".xlsx":
        try:
            with open_workbook(data) as workbook:
                for sheet in workbook.worksheets:
                    if sheet.sheet_state != "visible":
                        continue
                    lines = []
                    size = 0
                    for number, values in sheet_rows(sheet):
                        if not any(values):
                            continue
                        line = f"第 {number} 行 " + " | ".join(values)
                        size += len(line)
                        if size > MAX_CHUNKS * 720:
                            raise KnowledgeError("工作表过长，请拆分后添加")
                        lines.append(line)
                    if lines:
                        yield sheet.title, "\n".join(lines)
        except SourceError as exc:
            raise KnowledgeError(str(exc)) from exc
    elif ext == ".docx":
        from docx import Document
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if sum(e.file_size for e in z.infolist()) > 32 * 1024**2:
                raise KnowledgeError("文档过大，请拆分后添加")
        doc = Document(io.BytesIO(data))
        lines = [p.text for p in doc.paragraphs]
        for table in doc.tables:
            lines.extend(" ".join(cell.text for cell in row.cells) for row in table.rows)
        yield None, "\n".join(lines)
    else:
        yield None, data.decode("utf-8-sig")


def _chunks(data, ext):
    chunks = []
    try:
        for page, text in _pages(data, ext):
            text = text.strip()
            for start in range(0, len(text), 620):
                part = text[start:start+720].strip()
                if part:
                    chunks.append({"page": page, "text": part, "section": len(chunks)+1})
                if len(chunks) > MAX_CHUNKS:
                    raise KnowledgeError("文档超过 200 个片段，请拆分后添加")
                if start + 720 >= len(text):
                    break
    except KnowledgeError:
        raise
    except Exception as exc:
        raise KnowledgeError("解析失败，请检查文件格式、加密状态或 UTF-8 编码") from exc
    if not chunks:
        raise KnowledgeError("未提取到文字，请检查页面是否空白或扫描图像是否清晰")
    return chunks


def _model():
    return config.EMBED_MODEL if config.EMBED_URL else ""


def _vectors(texts):
    headers = {"Authorization": "Bearer " + config.EMBED_KEY} if config.EMBED_KEY else {}
    try:
        with httpx.Client(timeout=20, headers=headers) as client:
            for offset in range(0, len(texts), 16):
                batch = texts[offset:offset+16]
                res = client.post(config.EMBED_URL, json={"model": _model(), "input": batch})
                rows = sorted(res.raise_for_status().json()["data"], key=lambda r: r["index"])
                if len(rows) != len(batch):
                    raise ValueError()
                for row in rows:
                    vec = row["embedding"]
                    norm = math.hypot(*vec)
                    if not norm or not math.isfinite(norm):
                        raise ValueError()
                    yield [x/norm for x in vec]
    except (httpx.HTTPError, ValueError, TypeError, KeyError, OverflowError) as exc:
        raise KnowledgeError("向量服务暂不可用，请检查配置后重试") from exc


def index(key, path, *, previous=None):
    try:
        _validate(path)
        with artifacts._parent(key, path) as (fd, name):
            data, info = artifacts._read(fd, name)
    except (OSError, artifacts.ArchiveError) as exc:
        raise KnowledgeError("文件不可用，请检查路径、类型和大小") from exc
    chunks = _chunks(data, Path(path).suffix.lower())
    if _model():
        for chunk, vector in zip(chunks, _vectors([c["text"] for c in chunks])):
            chunk["vector"] = vector
    with projects._db() as db:
        if _stamp(info) != _current(key, path):
            raise KnowledgeError("文件已更新，请重新添加")
        if previous is not None:
            # Never resurrect an index removed while OCR or embedding was running.
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("""SELECT 1 FROM project_docs d JOIN project_sync s USING(project,path)
                                  WHERE d.project=? AND d.path=? AND d.stamp=? AND s.model=?""",
                              (key, path, previous, _model())).fetchone():
                return
        db.execute("INSERT OR REPLACE INTO project_docs VALUES(?,?,?,?,?,?)",
                   (key, path, _stamp(info) + "|" + hashlib.sha256(data).hexdigest(),
                    _model(), json.dumps(chunks, ensure_ascii=False), len(chunks)))
    return {"count": len(chunks)}


def remove(key, path):
    with projects._db() as db:
        db.execute("DELETE FROM project_sync WHERE project=? AND path=?", (key, path))
        db.execute("DELETE FROM project_docs WHERE project=? AND path=?", (key, path))
    return {"ok": True}


def set_sync(key, path, enabled):
    with projects._db() as db:
        if enabled:
            cursor = db.execute("""INSERT OR REPLACE INTO project_sync
                SELECT project,path,? FROM project_docs WHERE project=? AND path=?""", (_model(), key, path))
            if not cursor.rowcount:
                raise KnowledgeError("请先添加文档")
        else:
            db.execute("DELETE FROM project_sync WHERE project=? AND path=?", (key, path))
    return {"ok": True}


def _refresh(key):
    with projects._db() as db:
        rows = db.execute("""SELECT d.path,d.stamp,d.model FROM project_docs d
                             JOIN project_sync s USING(project,path) WHERE d.project=? AND s.model=?""",
                          (key, _model())).fetchall()
    failed = []
    for row in rows:
        path = row["path"]
        current = _current(key, path)
        if current and (row["stamp"].split("|")[0] != current or row["model"] != _model()):
            try:
                index(key, path, previous=row["stamp"])
            except KnowledgeError:
                failed.append(path)
    return failed


def listing(key):
    with projects._db() as db:
        rows = db.execute("SELECT path,stamp,model,count FROM project_docs WHERE project=? ORDER BY path",
                          (key,)).fetchall()
        synced = {r[0] for r in db.execute("SELECT path FROM project_sync WHERE project=? AND model=?", (key, _model()))}
        docs = []
        for row in rows:
            current = _current(key, row["path"])
            matches = _matches_source(db, key, row["path"], row["stamp"], current)
            docs.append(dict(path=row["path"], autoSync=row["path"] in synced, count=row["count"], missing=not current,
                             stale=not matches or row["model"] != _model()))
    known = {doc["path"] for doc in docs}
    candidates = []
    for path in files.list_workspace_rel_paths(key):
        try:
            _validate(path)
            if path not in known and _current(key, path):
                candidates.append(path)
        except (KnowledgeError, artifacts.ArchiveError):
            continue
    return dict(documents=docs, candidates=candidates, semantic=bool(_model()))


def _terms(text):
    for word in re.findall(r"[一-鿿]+|[a-z0-9]+", text.casefold()):
        if word[0] >= "一" and len(word) > 1:
            yield from (word[i:i+2] for i in range(len(word)-1))
        else:
            yield word


def search(key, query, limit=5, source="", context=False):
    query = query.strip()[:500]
    if not query:
        raise KnowledgeError("请输入检索内容")
    if source:
        try:
            _validate(source)
        except artifacts.ArchiveError as exc:
            raise KnowledgeError("文件路径无效") from exc
    failed = _refresh(key)
    terms = set(_terms(query))
    degraded = False
    vector = None
    if _model():
        try:
            vector = next(_vectors([query]))
        except KnowledgeError:
            degraded = True
    hits = []
    documents = 0
    complete = not source
    with projects._db() as db:
        for row in db.execute("SELECT * FROM project_docs WHERE project=?", (key,)):
            path = row["path"]
            if source and path != source:
                continue
            documents += 1
            if not _matches_source(db, key, path, row["stamp"], _current(key, path)):
                complete = False
                continue
            chunks = json.loads(row["chunks"])
            if len(chunks) != 1 or Path(path).suffix.lower() not in {".md", ".txt", ".csv", ".json"}:
                complete = False
            for index, chunk in enumerate(chunks):
                text = chunk["text"]
                score = len(terms.intersection(_terms(text))) / max(len(terms), 1)
                if query.casefold() in text.casefold():
                    score += 1
                vec = chunk.get("vector", [])
                if vector and row["model"] == _model() and len(vec) == len(vector):
                    cosine = sum(a*b for a, b in zip(vector, vec))
                    if cosine > 0.35:
                        score += cosine
                if score:
                    loc = f"第 {chunk['page']} 页 · " if chunk["page"] else ""
                    if isinstance(chunk["page"], str):
                        loc = f"工作表 {chunk['page']} · "
                    loc += f"片段 {chunk['section']}"
                    url = f"/workspace/{key}/file?" + urlencode({"path": path, "download": 1})
                    hit = dict(path=path, location=loc, text=text, url=url, score=score)
                    if context:
                        hit["neighbors"] = [
                            {"section": chunks[j]["section"], "text": chunks[j]["text"]}
                            for j in (index-1, index+1) if 0 <= j < len(chunks) and chunks[j]["page"] == chunk["page"]
                        ]
                    hits.append(hit)
    # Give equally strong matches from distinct documents a chance before a
    # long document's many overlapping chunks fill the entire result window.
    seen = set()
    for hit in hits:
        tie = hit["score"], hit["path"]
        hit["_duplicate"] = tie in seen
        seen.add(tie)
    hits.sort(key=lambda h: (-h["score"], h["_duplicate"], h["path"]))
    selected = hits[:max(1, min(10, limit))]
    for hit in selected:
        hit.pop("_duplicate")
    result = dict(hits=selected, degraded=degraded)
    if failed:
        result["syncFailed"] = failed
    if complete and not degraded and not failed and documents and len(selected) == documents:
        result["allIndexedText"] = True
    return result


def cited_context(key, answer):
    """Resolve prior project citations only while their indexed sources are current."""
    if not key or "/file?path=" not in answer:
        return {}
    pages = {}
    with projects._db() as db:
        for row in db.execute("SELECT path,stamp,chunks FROM project_docs WHERE project=?", (key,)):
            path = row["path"]
            url = f"/workspace/{key}/file?" + urlencode({"path": path, "download": 1})
            if url not in answer:
                continue
            if not _matches_source(db, key, path, row["stamp"], _current(key, path)):
                return {}
            chunks = json.loads(row["chunks"])
            if len(chunks) != 1 or len(chunks[0]["text"]) > 1200:
                return {}
            pages[url] = chunks[0]["text"]
            if len(pages) > 4:
                return {}
    return pages
