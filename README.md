# Cortex — 基于 CopilotKit + FastAPI/LangGraph 的智能体平台

一个小型、完全自包含的多智能体平台。后端基于 **FastAPI** + **LangGraph**
（智能体 + 工具 + 通过 **AG-UI** 协议暴露的 CopilotKit 运行时），前端是使用
**CopilotKit v2** 组件的 **React** 应用。模型可接入任意 **OpenAI 兼容**端点
（Ollama、本地 vLLM 或托管服务 — 见 `.env`）。

```
 frontend/ (Next.js + React)  -- AG-UI over /copilotkit -->   FastAPI 后端 :4111
    CopilotKit provider      <--- 流式事件 ---              协调器 (LangGraph)
    CopilotChat                                                       +-- planTask --> 规划器
    智能体选择器                                                    +-- researchTask --> 分析师
                                                                      +-- 子任务（并行工作者）
```

## 智能体

用户对话的入口是一个单一的 **协调器**（`coordinatorAgent`）。它是一个自给自足
的 LangGraph `create_react_agent`：以对话方式回答、在用户工作区中执行 shell
命令（`exec`）、实时联网搜索（`webSearch` / `fetchWeb`）、日期/单位/数学计算、
管理 TODO 清单、为独立的子任务派生并行子智能体（`subtasks`）、把规划/调研委派
给专职智能体（`planTask`、`researchTask`）、直接编辑用户文件
（`read`/`write`/`edit`/`glob`/`grep`）、执行多源调研（`domain_search`）、
召回历史会话（`conversation_search`），以及渲染富文本卡片（`show_widget`、
`present_files`、`askUserQuestion`）。

委派是一个干净、可检查的模式：协调器拥有委派工具，它运行一个聚焦的专职子智能体
（同样是 LangGraph 智能体），并通过同一条 AG-UI 流返回其结果。

## 按用户隔离

每个用户拥有一个隔离的 Docker 工作区容器（`cortex-ws-<userId>`），其
`/home/workspace` 绑定挂载到宿主目录（`~/.cortex/workspaces/<userId>`），容器
重建后数据依然保留。`exec` 工具和所有文件工具都以非 root 用户身份*在该容器内*
运行，因此提示词注入的指令无法触及其他用户的文件。长生命周期状态（`TODO.md`、
`USER.md`、`conversations.jsonl`）保存在绑定挂载的主目录中。

## 工具

- **exec** — 在用户工作区容器中执行 bash 命令（约 20 秒超时）
- **read / write / edit / glob / grep** — 工作区文件访问（路径安全、分页）
- **webSearch / fetchWeb** — 实时联网搜索 + 网页抓取
- **date / unit / calculator** — 时间、单位换算、算术
- **userMemory** — 保存/召回/删除用户长期画像（`USER.md`）
- **todo** — 复杂任务的结构化清单（`TODO.md`）
- **planTask / researchTask** — 委派给规划器 / 分析师专职智能体
- **subtasks** — 为独立子任务派生 2–5 个并行工作者子智能体
- **domain_search** — 带引用的系统化多源外部调研
- **conversation_search** — 搜索用户自己的历史会话
- **show_widget / present_files / askUserQuestion** — 聊天内富文本卡片

## 项目结构

```
backend/                    # FastAPI + LangGraph 后端（端口 4111）
├── app.py                  # FastAPI 应用（CORS + 路由）
├── run.sh                  # 开发运行脚本（宿主机进程）
├── requirements.txt
├── Dockerfile              # 后端容器镜像
├── docker-compose.yml      # 后端部署（docker-out-of-docker）
└── cortex/
    ├── config.py           # .env 配置
    ├── identity.py         # 每请求的当前用户 contextvar
    ├── llm.py              # ChatOpenAI 工厂（OpenAI 兼容）
    ├── acting.py           # 当前用户解析（会话 cookie，需登录）
    ├── files.py            # 路径安全的工作区文件工具
    ├── workspace_sandbox.py# 每用户 Docker 容器管理
    ├── stores.py           # TODO.md / USER.md / conversations.jsonl
    ├── agui_bridge.py      # POST /copilotkit 单路由（run/connect/info）
    ├── agents/
    │   ├── prompts.py      # 协调器系统提示词（+ 动态上下文）
    │   ├── context_compression.py  # 历史压缩 + 会话记录
    │   └── coordinator.py  # LangGraph 运行器 -> AG-UI 事件
    ├── tools/              # exec、files、web、calc、delegate、bridge 等
    ├── auth/               # scrypt SQLite 用户/会话 + /auth/* 路由
    └── workspace/          # /workspace/* + /admin/* 路由
frontend/                   # React 前端（Next.js，端口 3004）
└── src/                    # 应用视图 / 组件 / 数据
.env                        # 模型 / 工作区 / 认证配置
workspace.Dockerfile        # 每用户工作区容器镜像
```

## 运行

前置条件：**Docker**（后端容器 *和* 每用户工作区都需要）以及一个 OpenAI 兼容的
模型服务。

### 后端（FastAPI，端口 4111）— Docker（推荐）

后端运行在容器中（`backend/Dockerfile`），采用 *docker-out-of-docker*：宿主
`docker` 二进制和 `/var/run/docker.sock` 被绑定挂载，使后端仍能创建/管理每用户的
`cortex-ws-<userId>` 容器。所有状态（`~/.cortex`、认证数据库、工作区）都从宿主机
绑定挂载，仓库 `.env` 以只读方式挂载，因此重建镜像不会触碰用户数据。

```bash
cd /opt/Cortex/backend
docker compose up -d --build      # 构建并运行，restart: unless-stopped
docker compose logs -f cortex-backend
```

> 注意：镜像内的 Python 依赖通过 `pip` 安装（较快）。镜像内*不*通过 apt 安装
> docker CLI —— 它使用挂载进来的宿主二进制 —— 避免在出站受限环境中的慢速
> `apt-get` 步骤。

### 后端 — 备选：宿主机进程

直接在宿主机上运行（不用容器）：

```bash
cd /opt/Cortex/backend
pip install -r requirements.txt
./run.sh                      # 或：python3 -m uvicorn app:app --host 0.0.0.0 --port 4111
```

### 前端（Next.js，端口 3004）— 在另一个终端

```bash
cd /opt/Cortex/frontend && npm run dev
```

打开 **http://localhost:3004**，与 Cortex 对话。

Next.js 开发服务器把 `/copilotkit`、`/auth`、`/workspace` 代理到
`http://localhost:4111`，因此前端使用相对路径，规避 CORS。

## 配置

在 `/opt/Cortex/.env` 中设置：

```
MODEL_BASE_URL=http://192.168.0.6:8000   # OpenAI 兼容 base 地址（不带 /v1）
MODEL_NAME=qwen3.8-27b                   # 模型 id
MODEL_API_KEY=cortex                     # 任意值；多数本地服务会忽略它
PLANNER_MODEL=qwen3.8-27b                # 规划器模型（默认同 MODEL_NAME）

# 可选
PORT=4111
CORTEX_WS_IMAGE_VERSION=v3               # 工作区容器镜像版本
CORTEX_ADMIN_TOKEN=...                   # /admin/* 路由必需
CORTEX_COMPACT_AT=0                      # 0 -> 自动（检测到的上下文窗口的 80%）
```

## 各部分如何衔接

- **`POST /copilotkit`** 是 CopilotKit v2 的**单路由**端点。每个请求都是一个
  JSON 信封 `{ method, params, body }`：
  - `agent/run` — 以 AG-UI SSE 流式输出一轮对话（`RUN_STARTED` → 文本/工具
    事件 → `RUN_FINISHED`）
  - `agent/connect` — 回放线程的存储历史（使新线程可以逐字恢复）
  - `info` — 运行时信息（版本 + 智能体能力）
- 客户端先通过 `GET /copilotkit/info` 协商传输方式；非 2xx（本后端返回 404，
  与旧版单路由运行时一致）会使其回退到针对 `POST /copilotkit` 的单路由信封。
- **LangGraph**（`create_react_agent`）驱动模型；`astream_events` 输出被映射
  为 AG-UI 事件（`TEXT_MESSAGE_*`、`TOOL_CALL_*`、`TOOL_CALL_RESULT`）和
  CopilotKit v2 期望的 `data: {json}\n\n` SSE 帧（其 `EventEncoder.encodeSSE`，
  不做 protobuf 协商）。
- **当前用户**通过 `cortex_token` 会话 cookie 按请求解析为一个 `contextvars`
  值，使智能体工具和会话记录作用到正确的工作区。登录是必须的——没有有效会话
  的请求会得到 401。

## 接口

- `GET /health` — 存活检查
- `POST /copilotkit` — CopilotKit / AG-UI 单路由运行时
- `POST /auth/register` · `POST /auth/login` · `POST /auth/logout` · `GET /auth/me`
- `POST /workspace/{userId}/files` · `GET /workspace/{userId}/files`
- `GET /workspace/{userId}/tree` · `GET /workspace/{userId}/file?path=` · `POST /workspace/{userId}/exec`
- `POST /admin/workspace/upgrade`（需要 `x-admin-token`）

## 备注

- **AG-UI 历史**（供 `agent/connect` 回放）保存在**内存**中，重启后重置。
  每用户的*会话*文本持久化到各工作区的 `conversations.jsonl`。
- 旧的 Node/Mastra 后端已移除；前端未改动，与 AG-UI 单路由契约保持完全兼容。
