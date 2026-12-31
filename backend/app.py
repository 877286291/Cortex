"""Cortex backend — FastAPI app.

Replaces the old Node/Mastra server. The frontend (CopilotKit v2) talks to:
  - ``POST /copilotkit`` — AG-UI single-route envelope (run / connect / info)
  - ``/auth/*``          — built-in user + session auth
  - ``/workspace/*``     — per-user Docker workspace (upload / list / tree / file / exec)
  - ``/admin/*``         — workspace fleet management (admin token)

Run with:  uvicorn app:app --host 0.0.0.0 --port 4111   (see run.sh)
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from cortex import config, background_runs
from cortex.agui_bridge import router as agui_router, _run_stream
from cortex.model_registry import router as model_router
from cortex.connectors import router as connector_router
from cortex.schedules import router as schedule_router
from cortex.project_routes import router as project_router
from cortex.artifact_routes import router as artifact_router
from cortex.auth.routes import router as auth_router
from cortex.workspace.routes import router as workspace_router


@asynccontextmanager
async def lifespan(app):
    async with background_runs.scheduler(_run_stream):
        yield


app = FastAPI(lifespan=lifespan, title="Cortex", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)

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
app.include_router(artifact_router)
app.include_router(project_router)
app.include_router(schedule_router)
app.include_router(connector_router)
app.include_router(model_router)
app.include_router(auth_router)
app.include_router(workspace_router)


@app.get("/health")
async def health():
    return {"ok": True, "service": "cortex", "port": config.SERVER_PORT}


@app.get("/debug/async-tasks")
async def debug_async_tasks():
    """Dump every live asyncio task's suspended stack.

    Run-hang diagnostics: when a task waits forever on a future that never
    resolves, the event loop sits idle in epoll and py-spy only shows the OS
    threads — the suspended coroutine frames are invisible. ``Task.get_stack``
    exposes exactly those frames.
    """
    import asyncio

    out = []
    for t in asyncio.all_tasks():
        try:
            # py3.10 Task.get_stack(limit=...) returns live frame objects
            # with f_code/f_lineno/f_back (no f_filename).
            frames = "\n".join(
                f"    {f.f_code.co_filename.rsplit('/', 1)[-1]}:{f.f_lineno} in {f.f_code.co_name}"
                for f in t.get_stack(limit=14)
            )
        except Exception as e:  # noqa: BLE001 - diagnostic endpoint
            frames = f"    <stack unavailable: {e}>"
        coro = getattr(t, "_coro", None)
        name = getattr(coro, "__qualname__", "?") if coro is not None else "?"
        out.append(f"task={t.get_name()} coro={name} done={t.done()}\n{frames}")
    return {"count": len(out), "tasks": out}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host=config.HOST, port=config.SERVER_PORT, reload=False)
