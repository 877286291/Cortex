"""Read a bounded public HTTPS table, keeping raw rows out of the job journal."""
import asyncio
import csv
import datetime as dt
import hashlib
import io
import ipaddress
import json
import re
import socket
from decimal import Decimal, localcontext

import aiohttp
from yarl import URL

from .source_errors import SourceError

MAX_BYTES = 2 * 1024 * 1024
MAX_ROWS = 10_000
MAX_COLUMNS = 50
MAX_SAMPLE = 20
MAX_CELL = 160
SAMPLE_BUDGET = 12_000
_NUMBER = re.compile(r"[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]{1,2})?")


def endpoint(raw):
    try:
        url = URL(raw)
        if (not raw.lower().startswith("https://") or url.scheme != "https" or not url.raw_host
                or url.port != 443 or url.user is not None or url.password is not None
                or "#" in raw or "\\" in raw or any(c.isspace() or ord(c) < 32 for c in raw)):
            raise ValueError
        if any(re.search(r"token|secret|password|signature|api[-_]?key|^(key|auth|sig)$", k, re.I)
               for k in url.query):
            raise SourceError("请移除链接中的凭据，使用单独的 Bearer 令牌字段")
        return url
    except (ValueError, UnicodeError):
        raise SourceError("请使用不含账号、密码或片段的公网 HTTPS 直链（端口 443）") from None


def public_socket(addr_info):
    # Validate the actual numeric destination used by the connector, including
    # DNS retries and literal IPs. Do not resolve a checked name a second time.
    family, kind, proto, _, address = addr_info
    ip = ipaddress.ip_address(address[0])
    if (not ip.is_global or ip.is_multicast or ip.is_reserved
            or (ip.version == 6 and (ip not in ipaddress.ip_network("2000::/3") or ip.sixtofour or ip.teredo))
            or (ip.version == 4 and ip in ipaddress.ip_network("192.0.0.0/24"))):
        raise SourceError("数据源仅支持公网地址")
    return socket.socket(family, kind, proto)


async def download(url, token):
    headers = {"Accept-Encoding": "identity"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        async with aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(socket_factory=public_socket),
            timeout=aiohttp.ClientTimeout(total=25, connect=8),
            trust_env=False, auto_decompress=False, headers=headers,
        ) as client:
            async with client.get(url, allow_redirects=False) as response:
                if 300 <= response.status < 400:
                    raise SourceError("链接发生跳转，请使用最终的 CSV 或 JSON 下载地址")
                if response.status != 200:
                    raise SourceError(f"数据源返回 HTTP {response.status}，请检查链接与读取权限")
                if response.content_type in {"text/html", "application/xhtml+xml"}:
                    raise SourceError("链接返回网页，请提供数据文件或接口直链")
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise SourceError("请提供未压缩的数据源")
                data = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    data.extend(chunk)
                    if len(data) > MAX_BYTES:
                        raise SourceError("数据超过 2 MiB，请缩小查询范围")
                return data
    except asyncio.TimeoutError:
        raise SourceError("读取数据源超时，请稍后重试") from None
    except (aiohttp.ClientError, OSError, ValueError):
        raise SourceError("无法安全连接数据源，请检查公网地址和 HTTPS 证书") from None


def _object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise SourceError("JSON 中有重复字段，请检查源数据")
    return obj


def _invalid_number(_):
    raise SourceError("JSON 包含无效数字")


def _records(text, kind, path):
    if kind == "csv":
        reader = csv.reader(io.StringIO(text, newline=""), strict=True)
        header = [c.strip() for c in next(reader, [])]
        if not header or len(set(header)) != len(header):
            raise SourceError("CSV 需要首行表头，且列名不能重复")
        for row in reader:
            if not row:
                continue
            if len(row) != len(header):
                raise SourceError(f"CSV 第 {reader.line_num} 行列数与表头不一致")
            yield dict(zip(header, row))
    else:
        rows = json.loads(text, object_pairs_hook=_object, parse_float=str, parse_int=str,
                          parse_constant=_invalid_number)
        if path:
            for key in path.split("."):
                if not isinstance(rows, dict) or key not in rows:
                    raise SourceError("找不到指定的 JSON 数组路径")
                rows = rows[key]
        if not isinstance(rows, list):
            raise SourceError("JSON 需要对象数组，嵌套数组请填写路径，例如 data.items")
        for index, row in enumerate(rows, 1):
            if not isinstance(row, dict) or not row:
                raise SourceError(f"JSON 第 {index} 条记录必须是非空对象")
            yield row


def _display(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _statistics(name, rows):
    nonempty = 0
    numeric = True
    total = Decimal(0)
    smallest = largest = None
    for row in rows:
        value = row.get(name, "")
        if not value:
            continue
        nonempty += 1
        if not numeric or len(value) > 40 or not _NUMBER.fullmatch(value):
            numeric = False
            continue
        number = Decimal(value)
        total += number
        smallest = number if smallest is None else min(smallest, number)
        largest = number if largest is None else max(largest, number)
    result = dict(name=name, missing=len(rows) - nonempty)
    if numeric and nonempty:
        result.update(sum=str(total), min=str(smallest), max=str(largest))
    return result


class Snapshot(dict):
    """Only the bounded preview is serializable. Records live in the current run only."""
    def __init__(self, preview, records):
        super().__init__(preview)
        self.records = records


def parse(data, kind, path=""):
    try:
        text = data.decode("utf-8-sig")
        if not text.strip() or "\x00" in text or text.lstrip().startswith("<"):
            raise SourceError("未找到有效的表格数据，请检查直链和文件格式")
        rows = []
        columns = {}
        for row in _records(text, kind, path):
            if len(rows) >= MAX_ROWS:
                raise SourceError("数据超过 10000 行，请缩小查询范围")
            for key in row:
                if not key.strip() or len(key) > 80:
                    raise SourceError("字段名不能为空或超过 80 个字符")
                columns[key] = None
                if len(columns) > MAX_COLUMNS:
                    raise SourceError("数据超过 50 列，请减少字段")
            rows.append({key: _display(value) for key, value in row.items()})
        if not rows:
            raise SourceError("数据源没有记录，不能生成报表")
        with localcontext() as context:
            context.prec = 300  # bounded 40-character values, two-digit exponents, 10k rows
            stats = [_statistics(name, rows) for name in columns]
        sample = []
        remaining = SAMPLE_BUDGET
        clipped = False
        for row in rows[:MAX_SAMPLE]:
            cells = [row.get(name, "") for name in columns]
            preview = [v[:MAX_CELL] + "…" if len(v) > MAX_CELL else v for v in cells]
            remaining -= len(json.dumps(preview, ensure_ascii=False))
            if remaining < 0:
                break
            clipped |= cells != preview
            sample.append(preview)
        result = dict(rowCount=len(rows), columnCount=len(columns), columns=stats, rows=sample, clipped=clipped,
                      sampleCount=len(sample), digest=hashlib.sha256(data).hexdigest())
        json.dumps(result, ensure_ascii=False).encode("utf-8")
        return Snapshot(result, rows)
    except UnicodeError:
        raise SourceError("文件编码无效，请使用 UTF-8") from None
    except (csv.Error, ValueError, RecursionError):
        raise SourceError(f"{kind.upper()} 数据格式无效，请检查文件内容") from None


async def read(name, settings, token, check=None):
    url = endpoint(settings["url"])
    if check:
        await check()
    data = await download(url, token)
    result = await asyncio.to_thread(parse, data, settings["kind"], settings["path"])
    if check:
        await check()
    result.update(kind=settings["kind"], name=name, url=str(url.with_query(None)),
                  path=settings["path"], fetchedAt=dt.datetime.now(dt.timezone.utc).isoformat())
    return result
