# Cortex — a CopilotKit + Mastra agent platform

A small, fully self-contained multi-agent platform. The backend is built with
**Mastra** (agents + tools + the CopilotKit runtime exposed over the AG-UI
protocol) and the frontend is a **React** app using **CopilotKit** components.
Models run on **Ollama** (local, no API key required).

```
 web/  (Vite + React)   -- AG-UI over /copilotkit -->   Mastra server :4111
   CopilotKit provider      <--- streaming events ---     coordinator --+-- planTask --> planner
   CopilotChat                                                                    +-- researchTask --> analyst -- webSearch / calculator
   agent selector
```

## Three agents

| Agent | Role | Model |
|-------|------|-------|
| **Coordinator** (`coordinatorAgent`) | Default entry point. Routes requests, answers conversationally, or delegates. | `qwen2.5:7b` |
| **Planner** (`plannerAgent`) | Turns a goal into a tight, ordered plan of concrete steps. | `qwen3:0.6b` |
| **Analyst** (`analystAgent`) | Runs tools (web search + calculator) to answer factual / numeric questions. | `qwen2.5:7b` |

Delegation is a clean, inspectable pattern: the coordinator owns two
"delegation tools" (`planTask`, `researchTask`) that forward a task to the
planner / analyst and return their answer.

## Tools

- **webSearch** — a self-contained "search" over a curated knowledge base
  (offline + deterministic). Swap the body of `execute` for a real provider to
  make it live.
- **calculator** — a safe arithmetic evaluator (hand-rolled recursive-descent
  parser, no `eval`).

## Project layout

```
src/                      # Mastra backend (port 4111)
├── mastra/index.ts       # Mastra instance + /copilotkit route (registerCopilotKit)
├── llm.ts                # Ollama model factory (OpenAI-compatible, AI-SDK v5)
├── agents/
│   ├── coordinator.ts    # front door / router
│   ├── planner.ts
│   ├── analyst.ts
│   ├── delegate.ts       # makeDelegationTools()
│   └── index.ts
└── tools/
    ├── web-search.ts
    └── calculator.ts
web/                      # React frontend (Vite, port 8100)
└── src/App.tsx           # CopilotKit provider + CopilotChat + agent selector
.env                      # Ollama config
```

## Run it

Prereqs: Node >= 22.13 and an [Ollama](https://ollama.com) server with the
models in `.env` pulled (`ollama pull qwen2.5:7b`, `ollama pull qwen3:0.6b`).

```bash
# 1. Backend (Mastra, port 4111)
cd /opt/Cortex && npm run dev

# 2. Frontend (Vite, port 8100) — in a second terminal
cd /opt/Cortex/web && npm run dev
```

Open the Vite URL it prints (default **http://localhost:8100**). Pick an agent
from the sidebar and chat.

The Vite dev server proxies `/copilotkit` -> `http://localhost:4111`, so the
frontend uses a relative `runtimeUrl` and avoids CORS.

## Configuration

Set these in `/opt/Cortex/.env`:

```
OLLAMA_BASE_URL=http://localhost:11434   # Ollama server
OLLAMA_MODEL=qwen2.5:7b                  # main model (coordinator/analyst)
PLANNER_MODEL=qwen3:0.6b                 # planner model
```

> **Model note:** a 7B local model is the practical minimum for reliable
> tool-calling and delegation. Smaller models (e.g. 0.6b) chat fine but are
> weak at emitting structured tool calls — which is why the platform keeps the
> tool-calling logic on the 7b agents and the planner (a lighter task) on the
> smaller model.

## How the pieces connect

- **`registerCopilotKit`** (`@ag-ui/mastra/copilotkit`) mounts a
  CopilotKit-compatible endpoint at `/copilotkit` on the Mastra server. It
  exposes every agent registered on the Mastra instance.
- The CopilotKit frontend selects an agent with the `agentId` provider prop,
  which must match a **key** in the Mastra `agents` map (e.g.
  `coordinatorAgent`).
- Requests use the CopilotKit v2 **single-route** protocol
  (`{ method: "agent/run", params: { agentId }, body: { messages, ... } }`);
  `useSingleEndpoint={true}` on the provider tells the client to use it.
- `@ai-sdk/openai-compatible` talks to Ollama's OpenAI-compatible endpoint
  (`<base>/v1`). This yields an AI-SDK **v5** model, which is what Mastra's
  `stream()` (and thus the AG-UI route) requires.

## Endpoints

- `http://localhost:4111/health` — liveness
- `http://localhost:4111/api/agents` — list registered agents
- `http://localhost:4111/` — Mastra Studio (agent playground)
- `http://localhost:4111/copilotkit` — CopilotKit / AG-UI runtime

## Notes

- Storage is **in-memory** by default (fine for a demo; data resets on
  restart). For production, wire a persistent storage adapter (e.g.
  `@mastra/pg`) on the Mastra instance.
- For `mastra build` deployments, add `@copilotkit/runtime` to the bundler
  externals (it is not bundle-safe).
