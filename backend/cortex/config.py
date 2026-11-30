"""Central configuration, read from environment (mirrors the old Node .env)."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

# Load the repo-root .env (the model / workspace settings live there).
_REPO_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(_REPO_ROOT / ".env", override=False)
load_dotenv(_REPO_ROOT / "backend" / ".env", override=False)


def _int(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, "").strip())
        return v if v > 0 else default
    except ValueError:
        return default


# ── Model (OpenAI-compatible) ──────────────────────────────────────────────
MODEL_BASE_URL = os.environ.get(
    "MODEL_BASE_URL", os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
).rstrip("/")
MODEL_API_KEY = os.environ.get("MODEL_API_KEY", "cortex")
DEFAULT_MODEL = os.environ.get("MODEL_NAME", os.environ.get("OLLAMA_MODEL", "qwen3.8-27b"))
PLANNER_MODEL = os.environ.get("PLANNER_MODEL", DEFAULT_MODEL)

# ── Per-user workspace (host bind dir backing the Docker containers) ──────
WORKSPACE_BASE = Path(
    os.environ.get("CORTEX_WORKSPACE_DIR", os.path.join(os.path.expanduser("~"), ".cortex", "workspaces"))
)
WS_IMAGE_VERSION = os.environ.get("CORTEX_WS_IMAGE_VERSION", "v3")
WS_IMAGE = os.environ.get("CORTEX_WS_IMAGE", f"cortex-workspace:{WS_IMAGE_VERSION}")
WS_WORKDIR = "/home/workspace"
WS_USER = "wsuser"
WS_UID = "1000"
WORKSPACE_DOCKERFILE = _REPO_ROOT / "workspace.Dockerfile"

# ── Auth (SQLite) ──────────────────────────────────────────────────────────
AUTH_DB = Path(os.environ.get("CORTEX_AUTH_DB", os.path.join(os.path.expanduser("~"), ".cortex", "auth.db")))
SESSION_TTL_S = 7 * 24 * 3600
AUTH_COOKIE_NAME = "cortex_token"

# ── Context compression ────────────────────────────────────────────────────
COMPACT_AT = _int("CORTEX_COMPACT_AT", 0)  # 0 → auto (80% of detected window)
KEEP_MESSAGES = _int("CORTEX_KEEP_MESSAGES", 20)
MAX_SUMMARY_INPUT = _int("CORTEX_MAX_SUMMARY_INPUT", 150_000)

# ── Misc ───────────────────────────────────────────────────────────────────
ADMIN_TOKEN = os.environ.get("CORTEX_ADMIN_TOKEN", "")
WEB_SEARCH_OFFLINE = os.environ.get("CORTEX_WEB_SEARCH") == "offline"
SERVER_PORT = _int("PORT", 4111)
HOST = os.environ.get("MASTRA_HOST", "0.0.0.0")  # legacy name, keep parity
