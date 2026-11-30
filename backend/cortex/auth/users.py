"""Built-in user & session system (port of src/auth/users.ts).

- Storage: SQLite at ``CORTEX_AUTH_DB`` (default ``~/.cortex/auth.db``).
- Passwords: scrypt with a per-user salt.
- Sessions: 32 random-byte tokens, 7-day TTL; only the SHA-256 hash is stored.
- Identity travels to the client as a ``cortex_token`` cookie; direct HTTP routes
  (workspace) also accept an ``x-user-id`` header for scripted clients.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from .. import config

DB_PATH = config.AUTH_DB
SESSION_TTL_S = config.SESSION_TTL_S
COOKIE_NAME = config.AUTH_COOKIE_NAME


class AuthError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _hash_password(password: str, salt_hex: str) -> str:
    salt = bytes.fromhex(salt_hex)
    # Match Node's scryptSync defaults (N=16384, r=8, p=1, dklen=32, maxmem=32MiB).
    return hashlib.scrypt(password.encode(), salt=salt, n=1 << 14, r=8, p=1, dklen=32,
                          maxmem=32 * 1024 * 1024).hex()


@contextmanager
def _db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS users (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          pass_hash  TEXT NOT NULL,
          salt       TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        """
    )
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def assert_valid_username(username: str) -> None:
    s = (username or "").strip()
    if not (2 <= len(s) <= 32) or not _re_match(r"[a-z0-9._-]+", s.lower()):
        raise AuthError("用户名需为 2-32 位字母/数字（可含 . _ -）")
    if s.lower() in ("admin", "root", "system"):
        raise AuthError("该用户名不可用")


def assert_valid_password(password: str) -> None:
    if not isinstance(password, str) or not (6 <= len(password) <= 100):
        raise AuthError("密码需为 6-100 位")


def _re_match(pattern: str, s: str) -> bool:
    import re
    return re.fullmatch(pattern, s) is not None


def _now_iso() -> str:
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def register_user(username: str, password: str, name: str = "") -> dict:
    username = (username or "").strip()
    name = (name or "").strip()[:40] or username
    assert_valid_username(username)
    assert_valid_password(password)
    key = username.lower()
    salt = secrets.token_bytes(16).hex()
    with _db() as d:
        row = d.execute("SELECT id FROM users WHERE lower(id)=?", (key,)).fetchone()
        if row:
            raise AuthError("该用户名已被注册", 409)
        d.execute("INSERT INTO users (id,name,pass_hash,salt,created_at) VALUES (?,?,?,?,?)",
                  (key, name, _hash_password(password, salt), salt, _now_iso()))
        token = _new_token()
        _insert_session(d, key, token)
        user = d.execute("SELECT id,name,created_at FROM users WHERE id=?", (key,)).fetchone()
    return {"user": {"id": user["id"], "name": user["name"], "createdAt": user["created_at"]},
            "token": token}


def _new_token() -> str:
    return secrets.token_bytes(32).hex()


def _insert_session(d: sqlite3.Connection, user_id: str, token: str) -> None:
    now = int(time.time() * 1000)
    d.execute("INSERT INTO sessions (token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)",
              (_hash_token(token), user_id, _now_iso(), now + SESSION_TTL_S * 1000))
    d.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))


def login_user(username: str, password: str) -> dict:
    username = (username or "").strip().lower()
    with _db() as d:
        row = d.execute("SELECT id,name,pass_hash,salt,created_at FROM users WHERE lower(id)=?",
                        (username,)).fetchone()
        salt = row["salt"] if row else "00" * 16
        calc = _hash_password(password, salt)
        if not row:
            raise AuthError("用户名或密码错误", 401)
        ok = (row["salt"] == salt and hmac.compare_digest(calc.encode(), row["pass_hash"].encode()))
        if not ok:
            raise AuthError("用户名或密码错误", 401)
        drow = d.execute("SELECT id,name,created_at FROM users WHERE id=?", (row["id"],)).fetchone()
        token = _new_token()
        _insert_session(d, row["id"], token)
        return {"user": {"id": drow["id"], "name": drow["name"], "createdAt": drow["created_at"]},
                "token": token}


def user_from_token(token: str | None) -> dict | None:
    if not token:
        return None
    with _db() as d:
        row = d.execute(
            "SELECT u.id,u.name,u.created_at FROM sessions s JOIN users u ON u.id=s.user_id "
            "WHERE s.token_hash=? AND s.expires_at>?",
            (_hash_token(token), int(time.time() * 1000))).fetchone()
    if not row:
        return None
    return {"id": row["id"], "name": row["name"], "createdAt": row["created_at"]}


def logout_user(token: str | None) -> bool:
    if not token:
        return False
    with _db() as d:
        cur = d.execute("DELETE FROM sessions WHERE token_hash=?", (_hash_token(token),))
        return cur.rowcount > 0
