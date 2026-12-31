"""Immutable, owner-scoped workspace snapshots. All I/O runs in worker threads."""
from __future__ import annotations

import fcntl
import hashlib
import io
import zipfile
import zlib
import logging
import os
import secrets
import sqlite3
import stat
import time
from contextlib import contextmanager
from pathlib import Path

from . import config, identity, projects


class ArchiveError(Exception):
    def __init__(self, message: str, status=400):
        super().__init__(message)
        self.status = status


@contextmanager
def _db(uid, write=False):
    path = config.ARTIFACT_DB
    if path.resolve().is_relative_to(config.WORKSPACE_BASE.resolve()):
        raise ArchiveError("成果库必须存放在工作区之外", 500)
    path.parent.mkdir(parents=True, exist_ok=True)
    # Keep the workspace swap and both SQLite commits together. A reader may
    # reconcile a pending write only after its writer has exited or crashed.
    with open(str(path) + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        with _connection(path) as db:
            pending = db.execute("SELECT 1 FROM pending_writes LIMIT 1").fetchone()
            if pending or not _has_accounts(db):
                if not write:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                # A different reader may have upgraded the schema while we
                # waited for the exclusive lock.
                if not _has_accounts(db):
                    _migrate_accounts(db)
                with db:
                    _recover_writes(db, _account(uid))
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db


@contextmanager
def _connection(path):
    db = sqlite3.connect(path, timeout=15)
    db.row_factory = sqlite3.Row
    try:
        db.executescript("""
          CREATE TABLE IF NOT EXISTS blobs(
            uid TEXT, digest TEXT, size INTEGER, content BLOB, PRIMARY KEY(uid,digest));
          CREATE TABLE IF NOT EXISTS deliveries(
            uid TEXT, thread TEXT, run TEXT, revision INTEGER, PRIMARY KEY(uid,thread,run,revision));
          CREATE TABLE IF NOT EXISTS versions(
            id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, path TEXT, version INTEGER,
            digest TEXT, size INTEGER, createdAt INTEGER, source TEXT, threadId TEXT,
            runId TEXT, restoredFrom INTEGER, account TEXT NOT NULL, UNIQUE(uid,path,version));
          CREATE TABLE IF NOT EXISTS pending_writes(
            revision INTEGER PRIMARY KEY, inode TEXT, created INTEGER, thread TEXT, run TEXT);
        """)
        yield db
    finally:
        db.close()


def _has_accounts(db):
    return any(col["name"] == "account" for col in db.execute("PRAGMA table_info(versions)"))


def _account(uid):
    try:
        return projects.workspace_owner(uid)
    except projects.MissingProject as exc:
        raise ArchiveError("项目不存在", 404) from exc


def _migrate_accounts(db):
    """Keep version IDs, paths and deliveries scoped to their original workspace."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("ALTER TABLE versions ADD COLUMN account TEXT")
        db.execute("UPDATE versions SET account=uid")
        for row in db.execute("SELECT DISTINCT uid FROM versions WHERE uid GLOB 'proj-*'").fetchall():
            uid = row["uid"]
            try:
                account = projects.workspace_owner(uid)
            except projects.MissingProject:
                # Never guess who owns data from a missing project index.
                continue
            if uid != account:
                db.execute("UPDATE versions SET account=? WHERE uid=?", (account, uid))
                db.execute("UPDATE OR IGNORE blobs SET uid=? WHERE uid=?", (account, uid))
                db.execute("DELETE FROM blobs WHERE uid=?", (uid,))


def _path(raw: str, explicit=False):
    path = Path(raw.strip())
    if (path.is_absolute() or not path.name or ".." in path.parts or "\\" in raw
            or any(ord(c) < 32 for c in raw)):
        raise ArchiveError("文件路径无效")
    parts = path.parts
    if explicit and parts[0] == config.WS_TMP_DIRNAME:
        parts = parts[1:]
    if (not parts or any(p.startswith(".") or p in {"node_modules", "__pycache__"} for p in parts)
            or path.as_posix() in {"USER.md", "TODO.md", "conversations.jsonl"}):
        raise ArchiveError("临时文件、隐藏文件或系统记录无法归档")
    return path.as_posix()


@contextmanager
def _parent(uid, path, create=False):
    # Walk directories by descriptor so a concurrent rename or symlink cannot
    # redirect a restore outside this user's workspace.
    from .files import workspace_root
    root = workspace_root(uid)
    if root.name in (".", "..") or root == config.WORKSPACE_BASE:
        raise ArchiveError("工作区无效")
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    if create:
        root.mkdir(parents=True, exist_ok=True)
    fd = os.open(root, flags)
    try:
        for part in Path(path).parts[:-1]:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                    if os.geteuid() == 0:
                        os.chown(part, int(config.WS_UID), int(config.WS_UID), dir_fd=fd, follow_symlinks=False)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, Path(path).name
    finally:
        os.close(fd)


def _read(fd, name):
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ArchiveError("只能归档普通文件")
        data = f.read(config.ARTIFACT_FILE_LIMIT + 1)
        if len(data) > config.ARTIFACT_FILE_LIMIT:
            raise ArchiveError(f"超过单文件归档上限 {config.ARTIFACT_FILE_LIMIT // 1048576} MB", 413)
        return data, info


def _latest(db, uid, path):
    return db.execute("SELECT * FROM versions WHERE uid=? AND path=? ORDER BY version DESC LIMIT 1",
                      (uid, path)).fetchone()


def _associate(db, uid, row, source):
    # One unchanged snapshot can be delivered again by another task.
    if source in ("write", "edit", "present") and identity.run_id():
        db.execute("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?)",
                   (uid, identity.thread_id(), identity.run_id(), row["id"]))
    return dict(row)


def _save(db, uid, path, data, source, restored=None):
    latest = _latest(db, uid, path)
    digest = hashlib.sha256(data).hexdigest()
    if latest and latest["digest"] == digest and not restored:
        return _associate(db, uid, latest, source)
    account = _account(uid)
    if not db.execute("SELECT 1 FROM blobs WHERE uid=? AND digest=?", (account, digest)).fetchone():
        used = db.execute("SELECT coalesce(sum(size),0) FROM blobs WHERE uid=?", (account,)).fetchone()[0]
        if used + len(data) > config.ARTIFACT_USER_LIMIT:
            raise ArchiveError("成果库空间不足，请先移除不需要的成果", 413)
        db.execute("INSERT INTO blobs VALUES(?,?,?,?)", (account, digest, len(data), data))
    agent = source in ("write", "edit", "present")
    db.execute("""INSERT INTO versions(uid,path,version,digest,size,createdAt,source,threadId,runId,restoredFrom,account)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
               (uid, path, latest["version"] + 1 if latest else 1, digest, len(data),
                int(time.time() * 1000), source, identity.thread_id() if agent else "",
                identity.run_id() if agent else "", restored, account))
    return _associate(db, uid, _latest(db, uid, path), source)


_OFFICE_PARTS = {
    ".xlsx": ("xl/workbook.xml", "xl/worksheets/"),
    ".pptx": ("ppt/presentation.xml", "ppt/slides/"),
    ".docx": ("word/document.xml", "word/"),
}


def office_targets(paths):
    return sorted(path for path in paths if Path(path).suffix.lower() in _OFFICE_PARTS)


def initial_digests(uid, paths):
    """Missing is a known starting state. Inaccessible files cannot prove a change."""
    result = {}
    for raw in paths[:12]:
        try:
            with _parent(uid, _path(raw, explicit=True)) as (fd, name):
                data, _ = _read(fd, name)
                result[raw] = hashlib.sha256(data).hexdigest()
        except FileNotFoundError:
            result[raw] = None
        except (ArchiveError, OSError):
            continue
    return result


def changed_deliveries(uid, items, before):
    changed = []
    with _db(uid) as db:
        for item in items:
            path = item.get("target")
            if path not in before or item.get("archiveError") or not item.get("artifactId"):
                continue
            row = db.execute("SELECT digest FROM versions WHERE uid=? AND path=? AND id=?",
                             (uid, path, item["artifactId"])).fetchone()
            if row and row["digest"] != before[path]:
                changed.append(path)
    return changed


def stale_outputs(uid, versions):
    """Compare the current workspace with the exact receipts from this run."""
    stale = []
    with _db(uid) as db:
        for path, version in versions.items():
            row = db.execute("SELECT digest FROM versions WHERE uid=? AND path=? AND id=?",
                             (uid, path, version)).fetchone()
            if not row or initial_digests(uid, [path]).get(path) != row["digest"]:
                stale.append(path)
    return stale


def _check_office(path, data):
    """Check the exact archive being presented, without extracting any files."""
    parts = _OFFICE_PARTS.get(Path(path).suffix.lower())
    if not parts:
        return
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            members = package.infolist()
            if len(members) > 10000 or sum(m.file_size for m in members) > 128 * 1024 * 1024:
                raise ValueError("Office 文件超出结构检查范围，无法确认完整性")
            main, folder = parts
            names = {m.filename for m in members if m.file_size}
            if (not {"[Content_Types].xml", main} <= names
                    or not any(n.startswith(folder) and n.endswith(".xml") for n in names)
                    or package.testzip() is not None):
                raise ValueError("Office 文件缺少必要组件或校验失败，请重新生成")
    except (zipfile.BadZipFile, RuntimeError, zlib.error, EOFError) as exc:
        raise ValueError("Office 文件损坏或加密，无法确认完整性，请检查后重新交付") from exc


def capture_with_id(uid, raw, source="manual") -> dict:
    path = _path(raw, explicit=True)
    with _db(uid, write=True) as db, _parent(uid, path) as (fd, name):
        data, _ = _read(fd, name)
        if source == "present":
            _check_office(path, data)
        return _save(db, uid, path, data, source)


def capture(uid, raw, source="manual"):
    return capture_with_id(uid, raw, source)["version"]


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _inode(info):
    return f"{info.st_dev}:{info.st_ino}"


def _collect_blobs(db, account):
    db.execute("""DELETE FROM blobs WHERE uid=? AND digest NOT IN
                  (SELECT digest FROM versions WHERE account=?)""", (account, account))


def _recover_writes(db, account):
    """Resolve an interrupted rename without ever rewriting the live file."""
    rows = db.execute("""SELECT p.*, v.uid, v.path FROM pending_writes p
                         JOIN versions v ON v.id=p.revision WHERE v.account=?""", (account,)).fetchall()
    for row in rows:
        uid, revision = row["uid"], row["revision"]
        try:
            with _parent(uid, _path(row["path"], explicit=True)) as (fd, name):
                installed = _inode(os.stat(name, dir_fd=fd, follow_symlinks=False)) == row["inode"]
        except (FileNotFoundError, NotADirectoryError):
            installed = False
        if not installed:
            # Only undo the attempted delivery, never its committed backup.
            db.execute("DELETE FROM deliveries WHERE uid=? AND thread=? AND run=? AND revision=?",
                       (uid, row["thread"], row["run"], revision))
            if row["created"]:
                db.execute("DELETE FROM versions WHERE uid=? AND id=?", (uid, revision))
                _collect_blobs(db, account)
        db.execute("DELETE FROM pending_writes WHERE revision=?", (revision,))


def _replace(fd, name, data, info, *, db=None, version=None, created=False):
    tmp = ".version-" + secrets.token_hex(12)
    out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        with os.fdopen(out, "wb") as f:
            f.write(data)
            f.flush()
            if os.geteuid() == 0:
                os.fchown(f.fileno(), int(config.WS_UID), int(config.WS_UID))
            os.fchmod(f.fileno(), info.st_mode & 0o777 if info else 0o644)
            os.fsync(f.fileno())
            staged = os.fstat(f.fileno())
        if version is not None:
            # Commit the backup, the reserved new revision, and a recovery
            # marker BEFORE changing the only copy of a workspace draft.
            db.execute("INSERT INTO pending_writes VALUES(?,?,?,?,?)",
                       (version["id"], _inode(staged), created, identity.thread_id(), identity.run_id()))
            db.commit()
            if info is not None:
                try:
                    current = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    current = None
                if current is None or _stamp(current) != _stamp(info):
                    raise ArchiveError("文件已变更，请重新读取后编辑", 409)
        if db is not None and info is None:
            # A concurrent creator must not be overwritten.
            try:
                os.link(tmp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError as exc:
                raise ArchiveError("文件已变更，请重新读取后编辑", 409) from exc
        else:
            os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
        if version is not None:
            # The file and both revisions are durable now. If this housekeeping
            # commit fails, the next open verifies the inode and finishes it.
            try:
                with db:
                    db.execute("DELETE FROM pending_writes WHERE revision=?", (version["id"],))
            except sqlite3.Error:
                logging.exception("Deferred artifact journal cleanup for revision %s", version["id"])
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass


def _save_and_replace(db, uid, path, fd, name, data, source, *, expected=None, restored=None):
    current = info = None
    try:
        current, info = _read(fd, name)
    except FileNotFoundError:
        pass
    if identity.scheduled() and current is not None and current != data:
        raise ArchiveError("定时任务无法直接覆盖已有文件，请使用新文件名", 409)
    if expected is not None and current != expected:
        raise ArchiveError("文件已变更，请重新读取后编辑", 409)
    previous = _latest(db, uid, path)
    if current == data and restored and previous["version"] == restored:
        return dict(previous)
    if current is not None:
        previous = _save(db, uid, path, current, "backup")
    before = db.total_changes
    version = _save(db, uid, path, data, source, restored)
    if current != data:
        created = previous is None or previous["id"] != version["id"]
        # Recreating a missing file may reuse both the revision and the same
        # task's delivery. Such a retry has no new archive record to undo.
        pending = version if db.total_changes > before else None
        _replace(fd, name, data, info, db=db, version=pending, created=created)
    return version


def write_with_id(uid, raw, data, source, expected=None) -> dict | None:
    """Reserve both snapshots before changing the workspace file."""
    from .files import resolve_in_workspace
    target = resolve_in_workspace(uid, raw)
    try:
        path = _path(raw, explicit=source == "upload")
    except ArchiveError:
        # Hidden scratch files and system records are not deliverables.
        target.parent.mkdir(parents=True, exist_ok=True)
        if identity.scheduled():
            with target.open("xb") as out:
                out.write(data)
        else:
            target.write_bytes(data)
        return None
    with _db(uid, write=True) as db, _parent(uid, path, create=True) as (fd, name):
        if source == "upload" and not _latest(db, uid, path):
            # An input becomes an artifact only after an explicit save or an Agent edit.
            _replace(fd, name, data, None)
            return None
        if len(data) > config.ARTIFACT_FILE_LIMIT:
            raise ArchiveError("文件超过归档大小上限", 413)
        return _save_and_replace(db, uid, path, fd, name, data, source, expected=expected)


def write(uid, raw, data, source, expected=None):
    row = write_with_id(uid, raw, data, source, expected)
    return row["version"] if row else None


def listing(uid, thread=None, run=None):
    with _db(uid) as db:
        if thread and run:
            return [dict(row) for row in db.execute("""
                SELECT id,path,version,size,createdAt,source,threadId,runId,restoredFrom
                FROM versions WHERE uid=? AND id IN
                (SELECT revision FROM deliveries WHERE uid=? AND thread=? AND run=?)
                ORDER BY id DESC""", (uid, uid, thread, run))]
        rows = db.execute("""SELECT id,path,version,size,createdAt,source,threadId,runId,restoredFrom
                             FROM versions WHERE uid=? ORDER BY id DESC""", (uid,))
        return [dict(row) for row in rows]


def _version(db, uid, key):
    row = db.execute("""SELECT v.*,b.content FROM versions v JOIN blobs b
                        ON b.uid=v.account AND b.digest=v.digest WHERE v.uid=? AND v.id=?""", (uid, key)).fetchone()
    if not row:
        raise ArchiveError("找不到该版本", 404)
    return row


def download(uid, key):
    with _db(uid) as db:
        row = _version(db, uid, key)
        return Path(row["path"]).name, row["content"]


def _check_head(db, uid, path, expected):
    if _latest(db, uid, path)["id"] != expected:
        raise ArchiveError("该文件已有新版本，请刷新后重试", 409)


def restore(uid, key, expected):
    with _db(uid, write=True) as db:
        row = _version(db, uid, key)
        path = _path(row["path"], explicit=True)
        _check_head(db, uid, path, expected)
        with _parent(uid, path, create=True) as (fd, name):
            saved = _save_and_replace(db, uid, path, fd, name, row["content"], "restore",
                                      restored=row["version"])
        return saved["version"]


def remove(uid, key):
    with _db(uid, write=True) as db:
        row = db.execute("SELECT path,account FROM versions WHERE uid=? AND id=?", (uid, key)).fetchone()
        if not row:
            raise ArchiveError("找不到该成果", 404)
        _check_head(db, uid, row["path"], key)
        db.execute("""DELETE FROM deliveries WHERE uid=? AND revision IN
                      (SELECT id FROM versions WHERE uid=? AND path=?)""", (uid, uid, row["path"]))
        db.execute("DELETE FROM versions WHERE uid=? AND path=?", (uid, row["path"]))
        _collect_blobs(db, row["account"])


def restore_growth(uid, key):
    with _db(uid) as db:
        row = db.execute("SELECT path,size FROM versions WHERE uid=? AND id=?", (uid, key)).fetchone()
        if not row:
            raise ArchiveError("找不到该版本", 404)
        try:
            with _parent(uid, _path(row["path"], explicit=True)) as (fd, name):
                current = os.stat(name, dir_fd=fd, follow_symlinks=False).st_size
        except FileNotFoundError:
            current = 0
        return max(0, row["size"] - current)


def compare(uid, key):
    """Compare adjacent revisions without sending full document bodies to the list view."""
    import difflib

    with _db(uid) as db:
        rows = db.execute("""SELECT v.version,v.size,substr(b.content,1,131072) AS data
                             FROM versions v JOIN blobs b ON b.uid=v.account AND b.digest=v.digest
                             JOIN versions target ON target.uid=v.uid AND target.path=v.path
                             WHERE target.uid=? AND target.id=? AND v.version BETWEEN target.version-1 AND target.version
                             ORDER BY v.version""", (uid, key)).fetchall()
    if len(rows) != 2:
        raise ArchiveError("没有可比较的上一版本", 404)
    texts = []
    for row in rows:
        raw = row["data"] or b""
        if row["size"] > 131072 or raw.count(b"\n") > 2000:
            raise ArchiveError("文本超过 128 KB 或 2000 行，请下载后比较")
        try:
            if b"\x00" in raw:
                raise ArchiveError("仅支持文本版本对比")
            texts.append(raw.decode("utf8").splitlines(keepends=True))
        except UnicodeDecodeError as exc:
            raise ArchiveError("仅支持 UTF-8 文本对比") from exc
    return list(difflib.unified_diff(*texts, lineterm=""))[2:]


def preview(uid, raw, version, artifact_id=None):
    """Read the delivered revision even if the workspace file was deleted or replaced."""
    from .workspace_sandbox import FILE_READ_MAX, text_preview

    path = _path(raw, explicit=True)
    with _db(uid) as db:
        row = db.execute("SELECT id, size FROM versions WHERE uid=? AND path=? AND version=?",
                         (uid, path, version)).fetchone()
        # Earlier messages stored the path and version. New ones also pin the
        # immutable id across archive removal and recreation.
        if not row or (artifact_id is not None and artifact_id != row["id"]):
            raise ArchiveError("该归档版本已不可用", 404)
        result = dict(artifactId=row["id"], version=version, path=path, size=row["size"])
        if row["size"] > FILE_READ_MAX:
            result["notice"] = "文件较大，请下载该版本查看"
        else:
            result.update(text_preview(path, _version(db, uid, row["id"])["content"]))
        return result
