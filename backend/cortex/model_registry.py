"""Private OpenAI-compatible profiles. Only opaque IDs travel with runs."""
import ipaddress
import json
from typing import Literal, get_args
import socket
import sqlite3
import uuid

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, SecretStr, model_validator

from . import config, projects
from .connectors import SourceError, cipher, owner

router = APIRouter(prefix="/agent/models")


Effort = Literal["provider", "auto", "off", "minimal", "low", "medium", "high", "xhigh"]


class Options(BaseModel, extra="forbid"):
    contextWindow: int | None = Field(None, ge=1, le=2_147_483_647, strict=True)
    thinking: Effort = "provider"
    thinkingModes: list[Effort] | None = Field(None, min_length=1, max_length=len(get_args(Effort)))
    images: bool = False
    tools: bool = True

    @model_validator(mode="after")
    def validate_modes(self):
        if self.thinkingModes is None:
            self.thinkingModes = [self.thinking]
        if self.thinking not in self.thinkingModes or len(set(self.thinkingModes)) != len(self.thinkingModes):
            raise ValueError("思考档位不能重复，且必须包含当前选择")
        return self


def metadata(entry):
    values = {}
    for key in ("max_input_tokens", "context_length", "max_model_len", "context_window", "max_context_length"):
        value = entry.get(key)
        if isinstance(value, (str, int)) and str(value).isascii() and str(value).isdigit() and len(str(value)) <= 10:
            if 0 < int(value) <= 2_147_483_647:
                values["contextWindow"] = int(value)
                break
    effort = entry.get("default_reasoning_effort") or entry.get("reasoning_effort")
    if effort in get_args(Effort):
        values["thinking"] = effort
    caps = entry.get("capabilities")
    for field, keys in (("images", ("supports_vision", "vision", "supports_images")),
                        ("tools", ("supports_tool_calling", "supports_function_calling", "tool_calling", "tools"))):
        for source in (entry, caps):
            if isinstance(source, dict):
                flag = next((source[k] for k in keys if isinstance(source.get(k), bool)), None)
                if flag is not None:
                    values[field] = flag
                    break
    modalities = entry.get("input_modalities")
    if isinstance(modalities, list) and modalities:
        values.setdefault("images", "image" in modalities)
    return values


class Profile(BaseModel, extra="forbid", str_strip_whitespace=True):
    options: Options = Field(default_factory=Options)
    name: str = Field(min_length=1, max_length=80)
    model: str = Field(min_length=1, max_length=160, pattern=r"^\S+$")
    endpoint: str = Field(min_length=1, max_length=512)
    apiKey: SecretStr | None = None


_LAN = tuple(ipaddress.ip_network(net) for net in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7",
))


def allowed_ip(value):
    ip = ipaddress.ip_address(value)
    if any(ip in network for network in _LAN):
        return True
    return (ip.is_global and not ip.is_multicast and not ip.is_reserved
            and (ip.version == 4 or (ip in ipaddress.ip_network("2000::/3")
                 and not ip.sixtofour and not ip.teredo)))


def address(raw):
    if not raw:
        return ""
    try:
        url = httpx.URL(raw)
        if (url.scheme not in ("http", "https") or not url.host or url.port == 0
                or url.userinfo or "?" in raw or "#" in raw or "\\" in raw
                or any(c.isspace() for c in raw) or url.host.lower() == "localhost"):
            raise ValueError
        try:
            ip = ipaddress.ip_address(url.host)
        except ValueError:
            ip = None
        if ip and not allowed_ip(ip):
            raise ValueError
        base = str(url).rstrip("/")
        return base + "/v1" if not url.path.strip("/") else base
    except (ValueError, httpx.InvalidURL):
        raise HTTPException(400, "请填写有效的内网或公网 HTTP(S) 基础地址，不要包含凭据或查询参数") from None


def pin_destination(request):
    # Connect to the checked IP, preserving Host and TLS certificate verification.
    host = request.url.raw_host.decode()
    port = request.url.port or (443 if request.url.scheme == "https" else 80)
    for _, _, _, _, addr in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        if allowed_ip(addr[0]):
            request.extensions["sni_hostname"] = host
            request.url = request.url.copy_with(host=addr[0])
            return
    raise ValueError("请使用后端可访问的内网或公网地址")


def listing(uid):
    with projects._db() as db:
        rows = db.execute("""SELECT m.id,name,model,endpoint,secret IS NOT NULL AS hasKey,options
                             FROM custom_models m LEFT JOIN custom_model_options USING(id)
                             WHERE uid=? ORDER BY m.rowid""", (uid,))
        profiles = [dict(row, options=json.loads(row["options"] or "{}")) for row in rows]
    result = {"models": (*config.MODEL_CHOICES, *(p["id"] for p in profiles))}
    if profiles:
        result["profiles"] = profiles
    return result


def available(uid, key):
    if key in config.MODEL_CHOICES:
        return True
    with projects._db() as db:
        return bool(db.execute("SELECT 1 FROM custom_models WHERE uid=? AND id=?", (uid, key)).fetchone())


def resolve(uid, key):
    with projects._db() as db:
        row = db.execute("SELECT model,endpoint,secret,options FROM custom_models LEFT JOIN custom_model_options USING(id) WHERE uid=? AND id=?",
                         (uid, key)).fetchone()
    if not row:
        raise ValueError("模型已不可用，请重新选择")
    model, endpoint, secret, options = row
    try:
        return model, endpoint, cipher().decrypt(secret).decode() if secret else None, Options.model_validate_json(options or "{}")
    except (InvalidToken, SourceError):
        raise ValueError("无法读取模型密钥，请重新配置") from None


def save(uid, body, key=None):
    endpoint = address(body.endpoint)
    token = body.apiKey.get_secret_value().strip() if body.apiKey else ""
    if token and (not endpoint or len(token) > 4096 or not all(32 < ord(c) < 127 for c in token)):
        raise HTTPException(400, "请检查独立接口地址和 API Key")
    if body.name in config.MODEL_CHOICES:
        raise HTTPException(409, "名称与系统模型重复")
    try:
        secret = cipher().encrypt(token.encode()) if token else None
        with projects._db() as db:
            db.execute("BEGIN IMMEDIATE")
            if key:
                old = db.execute("SELECT endpoint,secret FROM custom_models WHERE uid=? AND id=?",
                                 (uid, key)).fetchone()
                if not old:
                    raise HTTPException(404, "模型不存在")
                if endpoint and old[1] and not token:
                    if endpoint != old[0]:
                        raise HTTPException(400, "更换接口地址时请重新填写 API Key")
                    secret = old[1]
                db.execute("UPDATE custom_models SET name=?,model=?,endpoint=?,secret=? WHERE id=?",
                           (body.name, body.model, endpoint, secret, key))
            else:
                key = "custom-" + uuid.uuid4().hex
                db.execute("INSERT INTO custom_models VALUES(?,?,?,?,?,?)",
                           (key, uid, body.name, body.model, endpoint, secret))
            db.execute("INSERT OR REPLACE INTO custom_model_options VALUES(?,?)",
                       (key, body.options.model_dump_json()))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "模型名称已存在") from None
    except SourceError:
        raise HTTPException(503, "服务尚未配置密钥加密功能") from None
    return {"id": key}


@router.post("")
def create(body: Profile, uid=Depends(owner)):
    return save(uid, body)


@router.put("/{key}")
def update(key: str, body: Profile, uid=Depends(owner)):
    return save(uid, body, key)


@router.delete("/{key}")
def remove(key: str, uid=Depends(owner)):
    with projects._db() as db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("""SELECT 1 FROM project_settings s JOIN projects p ON p.id=s.project
                         WHERE p.owner=? AND json_extract(s.settings,'$.model')=?""", (uid, key)).fetchone():
            raise HTTPException(409, "项目正在使用此模型，请先在项目设置中切换模型")
        if not db.execute("DELETE FROM custom_models WHERE uid=? AND id=?", (uid, key)).rowcount:
            raise HTTPException(404, "模型不存在")
        db.execute("DELETE FROM custom_model_options WHERE id=?", (key,))
    return {"ok": True}


class Probe(BaseModel, extra="forbid", str_strip_whitespace=True):
    id: str = Field(default="", max_length=160)
    endpoint: str = Field(default="", max_length=512)
    apiKey: SecretStr | None = None


@router.post("/probe")
def probe(body: Probe, uid=Depends(owner)):
    """Read the provider catalogue without sending chat history or running inference."""
    import time

    endpoint = address(body.endpoint)
    token = body.apiKey.get_secret_value().strip() if body.apiKey else ""
    if token and (not endpoint or len(token) > 4096 or not all(32 < ord(c) < 127 for c in token)):
        raise HTTPException(400, "请检查独立接口地址和 API Key")
    if endpoint and body.id and not token:
        try:
            _, old, saved, _ = resolve(uid, body.id)
        except ValueError:
            raise HTTPException(400, "请重新填写 API Key") from None
        if saved and endpoint != old:
            raise HTTPException(400, "更换接口地址时请重新填写 API Key")
        token = saved
    hooks = {"request": [pin_destination]} if endpoint else {}
    if not endpoint:
        endpoint = config.MODEL_BASE_URL.rstrip("/") + "/v1"
        token = config.MODEL_API_KEY
    start = time.monotonic()
    try:
        with httpx.Client(trust_env=False, timeout=8, event_hooks=hooks) as client, client.stream(
            "GET", endpoint + "/models", headers={"Authorization": "Bearer " + token} if token else {}
        ) as response:
            if response.status_code in (401, 403):
                raise HTTPException(400, "鉴权失败，请检查 API Key 和模型访问权限")
            if response.status_code != 200:
                raise HTTPException(400, f"读取模型列表失败（HTTP {response.status_code}），请检查基础地址或手动填写 ID")
            data = bytearray()
            for chunk in response.iter_bytes(65536):
                data.extend(chunk)
                if len(data) > 2_000_000 or time.monotonic() - start > 12:
                    raise HTTPException(400, "列表过大或响应过慢，请手动填写模型 ID")
            items = json.loads(data)
            if not isinstance(items, dict) or not isinstance(items.get("data"), list):
                raise ValueError
            names = sorted({item["id"] for item in items["data"] if isinstance(item, dict)
                            and isinstance(item.get("id"), str) and 0 < len(item["id"]) <= 160
                            and not any(c.isspace() for c in item["id"])})
            ids = set(names)
            details = {item["id"]: metadata(item) for item in items["data"]
                       if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"] in ids}
            return {"models": names, "details": details, "ms": round((time.monotonic() - start) * 1000)}
    except (OSError, httpx.HTTPError, ValueError, RecursionError):
        raise HTTPException(400, "无法读取模型列表，请检查网络、接口地址和 /models 支持情况") from None


@router.patch("/{key}/thinking")
def set_thinking(key: str, effort: Effort, uid=Depends(owner)):
    with projects._db() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""SELECT options FROM custom_models LEFT JOIN custom_model_options USING(id)
                            WHERE id=? AND uid=?""", (key, uid)).fetchone()
        if not row:
            raise HTTPException(404, "模型不存在")
        options = Options.model_validate_json(row["options"] or "{}")
        if effort not in options.thinkingModes:
            raise HTTPException(400, "请先在模型管理中启用该思考档位")
        db.execute("UPDATE custom_model_options SET options=json_set(options,'$.thinking',?) WHERE id=?",
                   (effort, key))
    return {"ok": True}
