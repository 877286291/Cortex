"""Cortex backend — FastAPI app.

Replaces the old Node/Mastra server. The frontend (CopilotKit v2) talks to:
  - ``POST /copilotkit`` — AG-UI single-route envelope (run / connect / info)
  - ``/auth/*``          — built-in user + session auth
  - ``/workspace/*``     — per-user Docker workspace (upload / list / tree / file / exec)
  - ``/admin/*``         — workspace fleet management (admin token)

Run with:  uvicorn app:app --host 0.0.0.0 --port 4111   (see run.sh)
"""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from cortex import config
from cortex.agui_bridge import router as agui_router
from cortex.auth.routes import router as auth_router
from cortex.workspace.routes import router as workspace_router

app = FastAPI(title="Cortex", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)

# The Vite dev server proxies /copilotkit /auth /workspace same-origin, so CORS is mostly a
# safety net; keep it open like the old Mastra server (origin: *).
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,  # cookies are same-origin via the proxy; no credentialed cross-origin
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Length", "X-Requested-With"],
)

app.include_router(agui_router)
app.include_router(auth_router)
app.include_router(workspace_router)


@app.get("/health")
async def health():
    return {"ok": True, "service": "cortex", "port": config.SERVER_PORT}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host=config.HOST, port=config.SERVER_PORT, reload=False)
