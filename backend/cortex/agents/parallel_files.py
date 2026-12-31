"""File ownership for siblings in one parallel tool step, including nested workers."""
from __future__ import annotations

import threading
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field

from .. import config, files


@dataclass
class Batch:
    owners: dict = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)


@dataclass
class Worker:
    batch: Batch
    delegated: bool = False
    written_this_round: set = field(default_factory=set)
    committed: list = field(default_factory=list)
    versions: dict = field(default_factory=dict)
    conflicts: set = field(default_factory=set)

    def conflict(self, path):
        self.conflicts.add(path.name)
        raise ValueError("文件并发冲突，请由协调器重新读取后串行处理")

    def remember(self, path, version):
        with self.batch.lock:
            self.versions[path] = version


current: ContextVar[Worker | None] = ContextVar("parallel_worker", default=None)


@contextmanager
def participate(batch, *, delegated=True):
    worker = Worker(batch, delegated)
    token = current.set(worker)
    try:
        yield worker
    finally:
        current.reset(token)


def relative_target(raw):
    # A worker may echo the sandbox mount. Never accept host paths or traversal.
    prefix = config.WS_WORKDIR.rstrip("/") + "/"
    if raw.startswith(prefix):
        parts = raw[len(prefix):].split("/")
        if all(part not in ("", ".", "..") for part in parts):
            return "/".join(parts)
    return raw


def tool_path(raw):
    worker = current.get()
    return relative_target(raw) if worker and worker.delegated else raw


def version(path):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def commit(operation, uid, raw, *args, **kwargs):
    worker = current.get()
    if worker is None:
        return operation(uid, raw, *args, **kwargs)
    path = files.resolve_in_workspace(uid, raw)
    # Keep ownership until every sibling finishes, even for non-overlapping calls.
    with worker.batch.lock:
        owner = worker.batch.owners.get(path)
        if (owner is not None and owner is not worker) or path in worker.written_this_round:
            worker.conflict(path)
        if path in worker.versions and worker.versions[path] != version(path):
            worker.conflict(path)
        result = operation(uid, raw, *args, **kwargs)
        worker.batch.owners[path] = worker
        if worker.delegated:
            worker.written_this_round.add(path)
            tool = "write" if operation is files.write_text_file else "edit"
            worker.committed.append({"tool": tool, "ok": True, **result})
        worker.versions[path] = version(path)
        return result
