"""Office → PDF preview conversion via headless LibreOffice.

Workspace Office files (.doc/.docx/.xls/.xlsx/.ppt/.pptx, plus ODF
.ods/.odt/.odp) are binary, so they preview as a PDF rendered by
``soffice --headless --convert-to pdf``. The PDF is cached under
``~/.cortex/preview-cache/<userId>/`` (next to the workspace tree, inside the
same bind mount, so it survives image rebuilds and is never listed in the
user's directory view).

Conversion takes a few seconds (soffice cold start per file), hence:
  * one global lock — concurrent soffice instances would only fight for CPU;
  * size+mtime-keyed cache — a file only reconverts after it changes.
"""
from __future__ import annotations

import asyncio
import hashlib
import shutil
import tempfile
import time
from pathlib import Path

from . import config, workspace_sandbox
from .workspace_sandbox import WorkspaceError

OFFICE_EXTS = {".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp"}

CONVERT_TIMEOUT_S = 120

CACHE_ROOT = config.WORKSPACE_BASE.parent / "preview-cache"
# Opportunistic cleanup on each conversion: cached PDFs this old are dropped.
CACHE_MAX_AGE_S = 7 * 24 * 3600

_convert_lock = asyncio.Lock()


def is_office_file(name: str) -> bool:
    return Path(name).suffix.lower() in OFFICE_EXTS


def _tail(err: bytes | None, n: int = 200) -> str:
    s = (err or b"").decode("utf-8", "ignore").strip()
    return s[-n:] or "未知错误"


def _prune_cache(cache_dir: Path, now: float | None = None) -> None:
    now = time.time() if now is None else now
    try:
        for f in cache_dir.iterdir():
            if f.is_file() and f.suffix == ".pdf" and now - f.stat().st_mtime > CACHE_MAX_AGE_S:
                f.unlink(missing_ok=True)
    except OSError:
        pass


async def office_preview_pdf(user_id: str, rel_path: str) -> Path:
    """Return a PDF rendering of the workspace file, converting on first use."""
    key = workspace_sandbox.sanitize_user_id(user_id)
    root = workspace_sandbox.host_dir(key).resolve()
    rel = (rel_path or "").strip().lstrip("/")
    src = (root / rel).resolve()
    if src != root and root not in src.parents:
        raise WorkspaceError("bad path")
    if not src.is_file():
        raise WorkspaceError("not found")
    if src.suffix.lower() not in OFFICE_EXTS:
        raise WorkspaceError("not an office file")

    st = src.stat()
    digest = hashlib.sha1(rel.encode()).hexdigest()[:12]
    cache_dir = CACHE_ROOT / key
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / f"{st.st_size}-{st.st_mtime_ns}-{digest}.pdf"
    return await _convert(src, cache_path)


async def archived_office_preview_pdf(user_id: str, name: str, data: bytes) -> Path:
    """Render immutable archive bytes without reading or replacing a workspace file."""
    suffix = Path(name).suffix.lower()
    if suffix not in OFFICE_EXTS:
        raise WorkspaceError("该文件不支持 Office 预览")
    cache_dir = CACHE_ROOT / workspace_sandbox.sanitize_user_id(user_id)
    cache_dir.mkdir(parents=True, exist_ok=True)
    digest = await asyncio.to_thread(hashlib.sha256, data)
    cache_path = cache_dir / f"archive-{digest.hexdigest()}{suffix}.pdf"
    if cache_path.is_file():
        return cache_path
    with tempfile.TemporaryDirectory(prefix="soffice-archive-") as tmp:
        src = Path(tmp) / ("source" + suffix)
        await asyncio.to_thread(src.write_bytes, data)
        return await _convert(src, cache_path)


async def _convert(src: Path, cache_path: Path) -> Path:
    cache_dir = cache_path.parent
    if cache_path.is_file():
        return cache_path

    async with _convert_lock:
        if cache_path.is_file():
            return cache_path
        _prune_cache(cache_dir)
        # A throwaway user profile per conversion avoids lock contention with
        # any other soffice state and keeps runs independent.
        profile = tempfile.mkdtemp(prefix="soffice-profile-")
        outdir = tempfile.mkdtemp(prefix="soffice-out-")
        try:
            proc = await asyncio.create_subprocess_exec(
                "soffice",
                "--headless", "--norestore", "--invisible",
                f"-env:UserInstallation=file://{profile}",
                "--convert-to", "pdf",
                "--outdir", outdir,
                str(src),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                _, err = await asyncio.wait_for(proc.communicate(), timeout=CONVERT_TIMEOUT_S)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                raise WorkspaceError("文件转换超时，请稍后再试")
            if proc.returncode != 0:
                raise WorkspaceError(f"文件转换失败：{_tail(err)}")
            produced = Path(outdir) / (src.stem + ".pdf")
            if not produced.is_file():
                raise WorkspaceError(f"文件转换失败：{_tail(err)}")
            # shutil.move (not os.replace): /tmp may be a different filesystem.
            shutil.move(str(produced), str(cache_path))
        finally:
            shutil.rmtree(profile, ignore_errors=True)
            shutil.rmtree(outdir, ignore_errors=True)
    return cache_path
