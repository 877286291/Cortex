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

# Models selectable in the composer's picker. Every choice is served by the same OpenAI-compatible endpoint
# (MODEL_BASE_URL / MODEL_API_KEY) — choices differ ONLY in the model id sent
# to the provider. DEFAULT_MODEL (env MODEL_NAME) is always included and is
# the fallback for runs that don't request a model.
EXTRA_MODEL_CHOICES = ()
MODEL_CHOICES = tuple(dict.fromkeys([DEFAULT_MODEL, *EXTRA_MODEL_CHOICES]))

# Thinking controls for the composer's picker. Two knobs, sent per run:
#   enableThinking (bool)  -> chat_template_kwargs={"enable_thinking": bool}
#                             (Qwen3 hybrid mode; sglang honours it)
#   thinkingEffort "auto" is resolved locally. Only provider efforts reach the model.
THINKING_EFFORT_CHOICES = ("auto", "low", "medium", "xhigh")

TOOL_PRESETS = os.environ.get("CORTEX_TOOL_PRESETS", "")

# ── Per-user workspace (host bind dir backing the Docker containers) ──────
WORKSPACE_BASE = Path(
    os.environ.get("CORTEX_WORKSPACE_DIR", os.path.join(os.path.expanduser("~"), ".cortex", "workspaces"))
)
SYSTEM_RULES = Path(os.environ.get("CORTEX_SYSTEM_RULES", str(WORKSPACE_BASE.parent / "SYSTEM.md")))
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
# Hidden scratch directory inside each workspace (``<workspace>/.tmp``). Everything
# a task produces that is NOT a deliverable — helper scripts, logs, downloaded
# payloads, intermediate conversions, browser screenshots — belongs here instead
# of the workspace root, which is the user's own file space. Dot-prefixed so it
# stays out of the file tree (workspace_sandbox._skip_dir) and out of the
# @-mention index (files.SKIP_DIRS), and pruned after WS_TMP_MAX_AGE_S.
WS_TMP_DIRNAME = os.environ.get("CORTEX_WS_TMP_DIRNAME", ".tmp")
if not WS_TMP_DIRNAME.startswith(".") or WS_TMP_DIRNAME in (".", "..") or "/" in WS_TMP_DIRNAME:
    raise ValueError("CORTEX_WS_TMP_DIRNAME must be a hidden directory name")
WS_TMP_MAX_AGE_S = _int("CORTEX_WS_TMP_MAX_AGE_DAYS", 7) * 86400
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
ZHIPU_API_KEY = os.getenv("ZHIPU_API_KEY", "").strip()
SERVER_PORT = _int("PORT", 4111)
HOST = os.environ.get("MASTRA_HOST", "0.0.0.0")  # legacy name, keep parity

TASK_DB = Path(os.environ.get("CORTEX_TASK_DB", AUTH_DB.with_name("tasks.db")))
TASK_CONCURRENCY = _int("CORTEX_TASK_CONCURRENCY", 4)

ARTIFACT_DB = Path(os.environ.get("CORTEX_ARTIFACT_DB", AUTH_DB.with_name("artifacts.db")))
ARTIFACT_FILE_LIMIT = _int("CORTEX_ARTIFACT_FILE_MB", 50) * 1024 * 1024
ARTIFACT_USER_LIMIT = _int("CORTEX_ARTIFACT_USER_MB", 1024) * 1024 * 1024
PROJECT_DB = Path(os.environ.get("CORTEX_PROJECT_DB", AUTH_DB.with_name("projects.db")))

# Only send project documents to an explicitly configured embedding provider.
EMBED_URL = os.getenv("CORTEX_EMBED_URL", "")
EMBED_MODEL = os.getenv("CORTEX_EMBED_MODEL", "")
EMBED_KEY = os.getenv("CORTEX_EMBED_KEY", "")
