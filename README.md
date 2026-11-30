# Cortex — a CopilotKit + FastAPI/LangGraph agent platform

A small, fully self-contained multi-agent platform. The backend is built with
**FastAPI** + **LangGraph** (the agent + tools + the CopilotKit runtime exposed
over the **AG-UI** protocol) and the frontend is a **React** app using
**CopilotKit v2** components. The model runs on any **OpenAI-compatible**
endpoint (Ollama, a local vLLM, or a hosted one — see `.env`).

```
 frontend/ (Next.js + React)  -- AG-UI over /copilotkit -->   FastAPI backend :4111
    CopilotKit provider      <--- streaming events ---      coordinator (LangGraph)
    CopilotChat                                                       +-- planTask --> planner
    agent selector                                                    +-- researchTask --> analyst
                                                                      +-- subtasks (parallel workers)
```

## The agent

A single **Coordinator** (`coordinatorAgent`) is the entry point the user talks
to. It is a LangGraph `create_react_agent` that is self-sufficient: it answers
conversationally, runs shell commands in the user's workspace (`exec`), searches
the live web (`webSearch` / `fetchWeb`), does date/unit/math, manages a TODO
checklist, spawns parallel sub-agents for independent sub-tasks (`subtasks`),
delegates planning / research to specialist agents (`planTask`, `researchTask`),
edits the user's files directly (`read`/`write`/`edit`/`glob`/`grep`), runs
multi-source research (`domain_search`), recalls past conversations
(`conversation_search`), and renders rich cards (`show_widget`, `present_files`,
`askUserQuestion`).

Delegation is a clean, inspectable pattern: the coordinator owns delegation
tools that run a focused specialist sub-agent (also a LangGraph agent) and return
its answer over the same AG-UI stream.

## Per-user isolation

Every user gets an isolated Docker workspace container (`cortex-ws-<userId>`)
whose `/home/workspace` is a bind mount to a host dir
(`~/.cortex/workspaces/<userId>`) that survives container rebuilds. The
`exec` tool and all file tools run *inside* that container as a non-root user,
so a prompt-injected instruction can't reach another user's files. Long-lived
state (`TODO.md`, `USER.md`, `conversations.jsonl`) lives in the bind-mounted
home.

## Tools

- **exec** — run a bash command in the user's workspace container (~20s timeout)
- **read / write / edit / glob / grep** — workspace file access (path-safe, paged)
- **webSearch / fetchWeb** — live web search + page fetch
- **date / unit / calculator** — time, unit conversion, arithmetic
- **userMemory** — save/recall/delete the user's long-term profile (`USER.md`)
- **todo** — structured checklist for complex tasks (`TODO.md`)
- **planTask / researchTask** — delegate to the Planner / Analyst specialists
- **subtasks** — spawn 2–5 parallel worker sub-agents on independent sub-tasks
- **domain_search** — systematic multi-source external research with citations
- **conversation_search** — search the user's own past conversations
- **show_widget / present_files / askUserQuestion** — in-chat rich cards

## Project layout

```
backend/                    # FastAPI + LangGraph backend (port 4111)
├── app.py                  # FastAPI app (CORS + routers)
├── run.sh                  # dev run script (host process)
├── requirements.txt
├── Dockerfile              # backend container image
├── docker-compose.yml      # backend deployment (docker-out-of-docker)
└── cortex/
    ├── config.py           # .env config
    ├── identity.py         # per-request acting-user contextvar
    ├── llm.py              # ChatOpenAI factory (OpenAI-compatible)
    ├── acting.py           # acting-user resolution (session cookie, login required)
    ├── files.py            # path-safe workspace file helpers
    ├── workspace_sandbox.py# per-user Docker container management
    ├── stores.py           # TODO.md / USER.md / conversations.jsonl
    ├── agui_bridge.py      # POST /copilotkit single-route (run/connect/info)
    ├── agents/
    │   ├── prompts.py      # coordinator system prompt (+ dynamic context)
    │   ├── context_compression.py  # history compaction + conversation record
    │   └── coordinator.py  # LangGraph runner -> AG-UI events
    ├── tools/              # exec, files, web, calc, delegate, bridge, ...
    ├── auth/               # scrypt SQLite users/sessions + /auth/* routes
    └── workspace/          # /workspace/* + /admin/* routes
frontend/                   # React frontend (Next.js, port 3004)
└── src/                    # app views / components / data
.env                        # model / workspace / auth config
workspace.Dockerfile        # image for per-user workspace containers
```

## Run it

Prereqs: **Docker** (for the backend container *and* per-user workspaces) and an
OpenAI-compatible model server.

### Backend (FastAPI, port 4111) — Docker (recommended)

The backend runs in a container (`backend/Dockerfile`) using *docker-out-of-docker*:
the host `docker` binary and `/var/run/docker.sock` are bind-mounted so the backend
can still create/manage the per-user `cortex-ws-<userId>` containers. All state
(`~/.cortex`, the auth DB, workspaces) is bind-mounted from the host, and the repo
`.env` is mounted read-only, so rebuilds never touch user data.

```bash
cd /opt/Cortex/backend
docker compose up -d --build      # build + run, restart: unless-stopped
docker compose logs -f cortex-backend
```

> Note: the image installs the Python deps with `pip` (fast). The docker CLI is
> *not* apt-installed inside the image — it is the host binary mounted in — which
> avoids a slow `apt-get` step on restricted egress.

### Backend — alternative: host process

Run it directly on the host (no container) instead:

```bash
cd /opt/Cortex/backend
pip install -r requirements.txt
./run.sh                      # or: python3 -m uvicorn app:app --host 0.0.0.0 --port 4111
```

### Frontend (Next.js, port 3004) — in a second terminal

```bash
cd /opt/Cortex/frontend && npm run dev
```

Open **http://localhost:3004**. Chat with Cortex.

The Vite dev server proxies `/copilotkit`, `/auth`, and `/workspace` to
`http://localhost:4111`, so the frontend uses relative paths and avoids CORS.

## Configuration

Set these in `/opt/Cortex/.env`:

```
MODEL_BASE_URL=http://192.168.0.6:8000   # OpenAI-compatible base (no /v1)
MODEL_NAME=qwen3.8-27b                   # model id
MODEL_API_KEY=cortex                     # any value; most local servers ignore it
PLANNER_MODEL=qwen3.8-27b                # planner model (defaults to MODEL_NAME)

# optional
PORT=4111
CORTEX_WS_IMAGE_VERSION=v3               # workspace container image version
CORTEX_ADMIN_TOKEN=...                   # required for /admin/* routes
CORTEX_COMPACT_AT=0                      # 0 -> auto (80% of detected context window)
```

## How the pieces connect

- **`POST /copilotkit`** is a CopilotKit v2 **single-route** endpoint. Every
  request is a JSON envelope `{ method, params, body }`:
  - `agent/run` — stream one turn as AG-UI SSE (`RUN_STARTED` → text/tool
    events → `RUN_FINISHED`)
  - `agent/connect` — replay a thread's stored history (so a fresh thread can
    be resumed verbatim)
  - `info` — runtime info (version + agent capabilities)
- The client negotiates the transport with `GET /copilotkit/info` first; a
  non-2xx (this backend returns 404, as the old single-route runtime did)
  makes it fall back to the single-route envelope against `POST /copilotkit`.
- **LangGraph** (`create_react_agent`) drives the model; `astream_events`
  output is mapped to AG-UI events (`TEXT_MESSAGE_*`, `TOOL_CALL_*`,
  `TOOL_CALL_RESULT`) and the `data: {json}\n\n` SSE frames CopilotKit v2
  expects (its `EventEncoder.encodeSSE` without protobuf negotiation).
- The **acting user** is resolved per request from the `cortex_token` session
  cookie via a `contextvars` value, so the agent's tools and the conversation
  record scope to the right workspace. Login is mandatory — requests without
  a valid session get 401.

## Endpoints

- `GET /health` — liveness
- `POST /copilotkit` — CopilotKit / AG-UI single-route runtime
- `POST /auth/register` · `POST /auth/login` · `POST /auth/logout` · `GET /auth/me`
- `POST /workspace/{userId}/files` · `GET /workspace/{userId}/files`
- `GET /workspace/{userId}/tree` · `GET /workspace/{userId}/file?path=` · `POST /workspace/{userId}/exec`
- `POST /admin/workspace/upgrade` (requires `x-admin-token`)

## Notes

- **AG-UI history** (for `agent/connect` replay) is held **in-memory** and
  resets on restart. Per-user *conversation* text is persisted to
  `conversations.jsonl` in each workspace.
- The old Node/Mastra backend has been removed; the frontend is unchanged and
  remains fully compatible with the AG-UI single-route contract.
