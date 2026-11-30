#!/usr/bin/env bash
# Run the Cortex FastAPI backend on its default port (4111).
set -euo pipefail
cd "$(dirname "$0")"

HOST="${MASTRA_HOST:-0.0.0.0}"
PORT="${PORT:-4111}"

exec python3 -m uvicorn app:app --host "$HOST" --port "$PORT" "$@"
