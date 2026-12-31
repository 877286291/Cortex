import asyncio
import json
import socket

import pytest

from cortex import config, connectors, online_table as table, task_store
from cortex.source_errors import SourceError


def test_csv_bom_quotes_full_statistics_and_sample():
    data = '\ufeff编号,金额,备注\r\n001,0.10,"华东,销售"\r\n002,0.20,"两\n行"\r\n' + '003,,\r\n' * 23 + '004,-0.01,末行'
    result = table.parse(data.encode(), "csv")
    assert result["rowCount"] == 26 and result["sampleCount"] == 20
    assert result["rows"][0] == ["001", "0.10", "华东,销售"]
    assert result["rows"][1][-1] == "两\n行"
    assert "sum" not in result["columns"][0]
    assert result["columns"][1] == dict(name="金额", missing=23, sum="0.29", min="-0.01", max="0.20")
    assert result["columns"][2]["missing"] == 23


def test_nested_json_sparse_columns_and_clipping():
    raw = {"data": {"items": [{"price": 2.5, "note": None}, {"qty": 1, "note": "z" * 300}]}}
    result = table.parse(json.dumps(raw).encode(), "json", "data.items")
    assert result["columnCount"] == 3 and result["clipped"]
    assert result["rows"][0] == ["2.5", "", ""]
    assert result["rows"][1][-1] == "1"
    assert result["columns"][0]["missing"] == 1
    assert "sum" not in result["columns"][1]


@pytest.mark.parametrize("data,kind,path", [
    (b"\xff", "csv", ""), (b"a,a\n1,2", "csv", ""), (b"a,\n1,2", "csv", ""),
    (b"a,b\n1", "csv", ""), (b"a,b", "csv", ""), (b"<html>\nlogin", "csv", ""),
    (b"[]", "json", ""), (b"{}", "json", "data"), (b"[1,2]", "json", ""),
    (b'[{"a":1,"a":2}]', "json", ""), (b'[{"a":NaN}]', "json", ""),
    (b"x\n" + b"1\n" * 10001, "csv", ""),
])
def test_invalid_rows_fail_closed(data, kind, path):
    with pytest.raises(SourceError):
        table.parse(data, kind, path)


@pytest.mark.parametrize("url", ["http://example.com", "https://user:pass@example.com",
                                 "https://example.com:444/path", "file:///tmp/report",
                                 "https://example.com/?api_key=hidden", "https://example.com/path#fragment"])
def test_reject_unsafe_addresses(url):
    with pytest.raises(SourceError):
        table.endpoint(url)


@pytest.mark.parametrize("ip", ["127.0.0.1", "10.0.5.1", "169.254.169.254", "100.64.0.1", "224.0.0.1",
                                "::1", "fc00::1", "::ffff:127.0.0.1", "64:ff9b::a00:1"])
def test_socket_only_connects_to_public_addresses(ip):
    with pytest.raises(SourceError):
        table.public_socket((socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)))


def test_migration_preserves_existing_github_connectors(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    with task_store.connection() as db:
        db.execute("CREATE TABLE connectors(id TEXT PRIMARY KEY, uid TEXT, project TEXT, repo TEXT, secret BLOB)")
        db.execute("INSERT INTO connectors VALUES('a','alice',NULL,'example/test',NULL)")
    task_store.initialize()
    task_store.initialize()
    assert connectors.listing("alice")[0]["repository"] == "example/test"
    assert connectors.lookup("alice", "a", None) == ("example/test", None, None)


def test_revoke_between_request_and_delivery(monkeypatch):
    revoked = False

    async def download(*args):
        nonlocal revoked
        revoked = True
        return b"x\n1"

    async def check():
        if revoked:
            raise SourceError("revoked")

    monkeypatch.setattr(table, "download", download)
    with pytest.raises(SourceError, match="revoked"):
        asyncio.run(table.read("table", dict(url="https://example.com", kind="csv", path=""), "", check))
