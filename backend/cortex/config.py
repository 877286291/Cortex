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
# Deployment-wide shared skill library (skills any user published from the
# Explore page; see cortex/skills.py). Sibling of the workspaces dir.
SHARED_SKILLS_DIR = Path(
    os.environ.get("CORTEX_SHARED_SKILLS_DIR", os.path.join(os.path.expanduser("~"), ".cortex", "shared_skills"))
)
# Per-user INSTALLED skills (copied out of the shared library via 安装 on the
# Explore page). Hidden outside the user's workspace so the file tree stays
# clean; layout <dir>/<uid>/<name>/SKILL.md. Published skills are NOT
# invocable until a user installs one.
INSTALLED_SKILLS_DIR = Path(
    os.environ.get("CORTEX_INSTALLED_SKILLS_DIR", os.path.join(os.path.expanduser("~"), ".cortex", "installed_skills"))
)
# Per-user OWN skills (created by the agent, uploaded, or published by the
# user themselves). Hidden outside the workspace so the file tree stays clean;
# layout <dir>/<uid>/<name>/SKILL.md. Legacy copies in the workspace
# ``skills/`` dir are migrated automatically (see skills.py).
MY_SKILLS_DIR = Path(
    os.environ.get("CORTEX_MY_SKILLS_DIR", os.path.join(os.path.expanduser("~"), ".cortex", "skills"))
)
WS_IMAGE_VERSION = os.environ.get("CORTEX_WS_IMAGE_VERSION", "v3")
WS_IMAGE = os.environ.get("CORTEX_WS_IMAGE", f"cortex-workspace:{WS_IMAGE_VERSION}")
WS_WORKDIR = "/home/workspace"
WS_USER = "wsuser"
WS_UID = "1000"
WORKSPACE_DOCKERFILE = _REPO_ROOT / "workspace.Dockerfile"
# Container-creation spec (resource limits). Bumping this recreates existing
# containers with the new flags — their data survives (workspace is a host
# bind mount). Kept separate from WS_IMAGE_VERSION so limit changes don't
# force a workspace-image rebuild.
WS_CONTAINER_SPEC = os.environ.get("CORTEX_WS_CONTAINER_SPEC", "limits-2")
WS_MEMORY_LIMIT = os.environ.get("CORTEX_WS_MEMORY_LIMIT", "2g")
# Docker defaults memory-swap to 2x memory (the container could spill into
# host swap and exceed the RAM cap); pin it to the memory value = no swap.
WS_MEMORY_SWAP = os.environ.get("CORTEX_WS_MEMORY_SWAP", WS_MEMORY_LIMIT)
WS_CPU_LIMIT = os.environ.get("CORTEX_WS_CPUS", "2")
WS_PIDS_LIMIT = _int("CORTEX_WS_PIDS_LIMIT", 512)
# Per-user total storage cap (host workspace dir + container writable layer).
# Enforced in the app because this host (overlayfs on ext4) cannot set
# per-container size limits via the Docker storage driver.
WS_STORAGE_LIMIT_BYTES = _int("CORTEX_WS_STORAGE_LIMIT_MB", 10 * 1024) * 1024 * 1024

# ── Auth (SQLite) ──────────────────────────────────────────────────────────
AUTH_DB = Path(os.environ.get("CORTEX_AUTH_DB", os.path.join(os.path.expanduser("~"), ".cortex", "auth.db")))
SESSION_TTL_S = 7 * 24 * 3600
AUTH_COOKIE_NAME = "cortex_token"

# ── Tool approval (human-in-the-loop) ──────────────────────────────────────
# Comma-separated tool names that must be approved by the user before running.
APPROVAL_TOOLS = {t.strip() for t in os.environ.get("CORTEX_APPROVAL_TOOLS", "exec").split(",")
                  if t.strip()}
APPROVAL_TIMEOUT_S = _int("CORTEX_APPROVAL_TIMEOUT_S", 120)

# ── User questions (human-in-the-loop multiple choice) ─────────────────────
# Tools that pause the run and put a multiple-choice question to the user;
# the answer comes back via POST /agent/tool-question (cortex/approval.py).
QUESTION_TOOLS = {t.strip() for t in os.environ.get("CORTEX_QUESTION_TOOLS", "askUserQuestion")
                  .split(",") if t.strip()}
QUESTION_TIMEOUT_S = _int("CORTEX_QUESTION_TIMEOUT_S", 300)

# ── Context compression ────────────────────────────────────────────────────
COMPACT_AT = _int("CORTEX_COMPACT_AT", 0)  # 0 → auto (80% of detected window)
KEEP_MESSAGES = _int("CORTEX_KEEP_MESSAGES", 20)
MAX_SUMMARY_INPUT = _int("CORTEX_MAX_SUMMARY_INPUT", 150_000)

# ── Misc ───────────────────────────────────────────────────────────────────
# The user-facing timezone (the container itself runs UTC). Used for the
# time-of-day habit suggestions on the new-chat page.
USER_TZ = os.environ.get("CORTEX_USER_TZ", "Asia/Shanghai")
ADMIN_TOKEN = os.environ.get("CORTEX_ADMIN_TOKEN", "")
WEB_SEARCH_OFFLINE = os.environ.get("CORTEX_WEB_SEARCH") == "offline"
SERVER_PORT = _int("PORT", 4111)
HOST = os.environ.get("MASTRA_HOST", "0.0.0.0")  # legacy name, keep parity
