"""Shared bounded XLSX parsing for analysis and indexing."""
from contextlib import contextmanager
import io
import zipfile

from . import online_table
from .source_errors import SourceError


@contextmanager
def open_workbook(raw):
    from openpyxl import load_workbook
    from openpyxl.utils.exceptions import InvalidFileException

    if len(raw) > online_table.MAX_BYTES:
        raise SourceError("Excel 超过 2 MiB，请拆分文件")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if len(archive.filelist) > 1000 or sum(f.file_size for f in archive.filelist) > 16 * 1024**2:
                raise SourceError("Excel 解压后过大，请拆分工作簿")
        workbook = load_workbook(io.BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        try:
            yield workbook
        finally:
            workbook.close()
    except (zipfile.BadZipFile, ValueError, KeyError, InvalidFileException, OSError, SyntaxError) as exc:
        raise SourceError("无法读取工作簿，请检查 XLSX 文件") from exc


def sheet_rows(selected):
    selected.reset_dimensions()
    for i, cells in enumerate(selected.iter_rows(), 1):
        if i > online_table.MAX_ROWS + 1 or len(cells) > online_table.MAX_COLUMNS:
            raise SourceError("Excel 最多支持 10000 行数据、50 列")
        if any(c.data_type in ("f", "e") for c in cells):
            raise SourceError("工作表含公式或错误单元格，请先核对并转为值")
        yield i, ["" if c.value is None else str(c.value).strip() for c in cells]
