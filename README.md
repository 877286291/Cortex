# Cortex

> 一个小型、完全自包含的多智能体平台 —— **FastAPI + LangGraph** 后端，**Next.js + React** 前端（聊天 UI 与 AG-UI 客户端均为自研，无 CopilotKit 运行时依赖），通过 **AG-UI** 协议流式对话，每位用户拥有隔离的 Docker 工作区。

![FastAPI](https://img.shields.io/badge/FastAPI-009688?style=flat-square&logo=fastapi&logoColor=white)
![LangGraph](https://img.shields.io/badge/LangGraph-1E88E5?style=flat-square)
![AG-UI](https://img.shields.io/badge/AG--UI-FF6B35?style=flat-square)
![Next.js](https://img.shields.io/badge/Next.js-000000?style=flat-square&logo=nextdotjs&logoColor=white)
![React](https://img.shields.io/badge/React-61DAFB?style=flat-square&logo=react&logoColor=000000)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square&logo=python&logoColor=white)

## 目录

- [特性](#特性)
- [架构](#架构)
- [智能体与委派](#智能体与委派)
- [工具集](#工具集)
- [按用户隔离](#按用户隔离)
- [项目结构](#项目结构)
- [快速开始](#快速开始)
- [配置](#配置)
- [各部分如何衔接](#各部分如何衔接)
- [接口一览](#接口一览)
- [备注](#备注)

## 特性

- **多智能体协作** — 单一协调器入口，规划 / 调研委派给专职子智能体，独立子任务可派生 2–5 个并行工作者
- **按用户隔离** — 每人一个专属 Docker 工作区容器，`exec` 与文件操作以非 root 身份在容器内运行，提示词注入无法越界触达他人文件
- **完整文件操作** — 新建 / 重命名 / 移动 / 删除 / 单文件与批量上传（可指定目录、保留文件夹结构）/ 树形浏览 / 在线预览（图片、PDF、Office）/ 下载
- **丰富工具集** — shell 执行、文件编辑、联网搜索、算术与单位换算、长期记忆、TODO 清单、带引用的多源调研、历史会话召回
- **灵活模型接入** — 任意 OpenAI 兼容端点（Ollama、本地 vLLM 或托管服务）
- **完全自包含** — 认证库、工作区、会话记录均经宿主绑定挂载持久化，重建镜像不触碰用户数据

## 架构

```
frontend/ (Next.js + React, 端口 3004)
  自研聊天 UI（会话侧栏 · TipTap 富文本输入 · Markdown 渲染）
  工作区面板（目录 / 终端 / 预览）
        │
        │   POST /copilotkit ──────── AG-UI 协议（SSE 流式）─────────▶
        │   ◀──────────────── 流式事件（文本 / 工具调用 / 结果）────────
        ▼
backend/ (FastAPI + LangGraph, 端口 4111)
  │
  ├── coordinator (coordinatorAgent) ── 唯一对话入口
  │     ├─ planTask       → 规划器（Planner）
  │     ├─ researchTask   → 分析师（Analyst）
  │     ├─ subtasks       → 2–5 个并行工作者子智能体
  │     └─ exec / read / write / edit / webSearch / … （全部工具）
  │
  └── 工作区容器（Docker，按用户隔离）
        cortex-ws-<userId> :  /home/workspace → ~/.cortex/workspaces/<userId>
```

## 智能体与委派

用户对话的入口是一个单一的 **协调器**（`coordinatorAgent`）。它是一个自给自足的
LangGraph `create_react_agent`：以对话方式回答、在用户工作区中执行 shell 命令
（`exec`）、实时联网搜索（`webSearch` / `fetchWeb`）、日期 / 单位 / 数学计算、
管理 TODO 清单、为独立的子任务派生并行子智能体（`subtasks`）、把规划 / 调研委派
给专职智能体（`planTask`、`researchTask`）、直接编辑用户文件
（`read` / `write` / `edit` / `glob` / `grep`）、执行多源调研（`domain_search`）、
召回历史会话（`conversation_search`），以及渲染富文本卡片（`show_widget`、
`present_files`、`askUserQuestion`）。

委派是一个干净、可检查的模式：协调器拥有委派工具，它运行一个聚焦的专职子智能体
（同样是 LangGraph 智能体），并通过同一条 AG-UI 流返回其结果。

## 工具集

| 工具 | 说明 |
| --- | --- |
| `exec` | 在用户工作区容器中执行 bash 命令（约 20 秒超时） |
| `read` / `write` / `edit` / `glob` / `grep` | 工作区文件访问（路径安全、分页） |
| `webSearch` / `fetchWeb` | 实时联网搜索 + 网页抓取 |
| `date` / `unit` / `calculator` | 时间、单位换算、算术 |
| `userMemory` | 保存 / 召回 / 删除用户长期画像（`USER.md`） |
| `todo` | 复杂任务的结构化清单（`TODO.md`） |
| `planTask` / `researchTask` | 委派给规划器 / 分析师专职智能体 |
| `subtasks` | 为独立子任务派生 2–5 个并行工作者子智能体 |
| `domain_search` | 带引用的系统化多源外部调研 |
| `conversation_search` | 搜索用户自己的历史会话 |
| `show_widget` / `present_files` / `askUserQuestion` | 聊天内富文本卡片 |

## 按用户隔离

每个用户拥有一个隔离的 Docker 工作区容器（`cortex-ws-<userId>`），其
`/home/workspace` 绑定挂载到宿主目录（`~/.cortex/workspaces/<userId>`），容器
重建后数据依然保留。`exec` 工具和所有文件工具都以非 root 用户身份*在该容器内*
运行，因此提示词注入的指令无法触及其他用户的文件。长生命周期状态（`TODO.md`、
`USER.md`、`conversations.jsonl`）保存在绑定挂载的主目录中。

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
    ├── agui_bridge.py      # POST /copilotkit 单路由（run/connect/stop/suggest/info）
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

## 快速开始

前置条件：**Docker**（后端容器 *和* 每用户工作区都需要）以及一个 OpenAI 兼容的
模型服务，并在仓库根目录 `.env` 中完成[配置](#配置)。

### 1. 后端（Docker，推荐）

```bash
cd /opt/Cortex/backend
docker compose up -d --build      # 构建并运行，restart: unless-stopped
docker compose logs -f cortex-backend
```

后端运行在容器中（`backend/Dockerfile`），采用 *docker-out-of-docker*：宿主
`docker` 二进制和 `/var/run/docker.sock` 被绑定挂载，使后端仍能创建 / 管理每用户的
`cortex-ws-<userId>` 容器。所有状态（`~/.cortex`、认证数据库、工作区）都从宿主机
绑定挂载，仓库 `.env` 以只读方式挂载，因此重建镜像不会触碰用户数据。

> 注意：镜像内的 Python 依赖通过 `pip` 安装（较快）。镜像内*不*通过 apt 安装
> docker CLI —— 它使用挂载进来的宿主二进制 —— 避免在出站受限环境中的慢速
> `apt-get` 步骤。

<details>
<summary>备选：宿主机进程（不用容器）</summary>

```bash
cd /opt/Cortex/backend
pip install -r requirements.txt
./run.sh                      # 或：python3 -m uvicorn app:app --host 0.0.0.0 --port 4111
```

</details>

### 2. 前端（另一个终端）

```bash
cd /opt/Cortex/frontend && npm run dev
```

打开 **http://localhost:3004**，与 Cortex 对话。

Next.js 开发服务器把 `/copilotkit`、`/auth`、`/workspace` 代理到
`http://localhost:4111`，因此前端使用相对路径，规避 CORS。

## 配置

在 `/opt/Cortex/.env` 中设置：

| 变量 | 必填 | 说明 |
| --- | :-: | --- |
| `MODEL_BASE_URL` | ✔ | OpenAI 兼容 base 地址（不带 `/v1`），如 `http://192.168.0.6:8000` |
| `MODEL_NAME` | ✔ | 模型 id，如 `qwen3.8-27b` |
| `MODEL_API_KEY` | ✔ | 任意值；多数本地服务会忽略它 |
| `PLANNER_MODEL` | | 规划器模型（默认同 `MODEL_NAME`） |
| `PORT` | | 后端端口（默认 `4111`） |
| `CORTEX_WS_IMAGE_VERSION` | | 工作区容器镜像版本（默认 `v3`） |
| `CORTEX_ADMIN_TOKEN` | 仅 `/admin/*` | `/admin/*` 路由必需的令牌 |
| `CORTEX_COMPACT_AT` | | 压缩触发阈值；`0` = 自动（检测到的上下文窗口的 80%） |

## 各部分如何衔接

- **`POST /copilotkit`** 是 AG-UI **单路由**端点（路径名沿用 CopilotKit v2 单路由
  契约）。每个请求都是一个 JSON 信封 `{method, body}`：
  - `agent/run` — 以 AG-UI SSE 流式输出一轮对话（`RUN_STARTED` → 文本 / 工具
    事件 → `RUN_FINISHED`）
  - `agent/connect` — 回放线程的存储历史（使新线程可以逐字恢复）
  - `agent/stop` — 中止该线程当前正在运行的对话
  - `agent/suggest` — 生成建议（备用）
  - `info` — 运行时信息（版本 + 智能体能力）
- 前端是**自研的 AG-UI 客户端**（`src/lib/api.ts`）：直接对接单路由端点、
  用 `fetch` + `ReadableStream` 手动解析 SSE，不依赖 CopilotKit 运行时，也没有
  传输协商步骤（旧 CopilotKit 客户端的 `GET /copilotkit/info` 协商已不存在，
  后端对该路径仍返回 404，与旧版单路由运行时一致）。
- **LangGraph**（`create_react_agent`）驱动模型；`astream_events` 输出被映射
  为 AG-UI 事件（`TEXT_MESSAGE_*`、`TOOL_CALL_*`、`TOOL_CALL_RESULT`），以
  `data: {json}\n\n` SSE 帧输出（不做 protobuf 协商，前端直接逐帧解析）。
- **当前用户**通过 `cortex_token` 会话 cookie 按请求解析为一个 `contextvars`
  值，使智能体工具和会话记录作用到正确的工作区。登录是必须的——没有有效会话
  的请求会得到 401。

## 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活检查 |
| `POST` | `/copilotkit` | AG-UI 单路由运行时（`agent/run` · `agent/connect` · `agent/stop` · `agent/suggest` · `info`） |
| `POST` | `/auth/register` · `/auth/login` · `/auth/logout` | 注册 / 登录（发 `cortex_token` cookie）/ 登出 |
| `GET` | `/auth/me` | 当前用户信息 |
| `POST` | `/workspace/{userId}/files/upload` | 批量上传（重复 `files` + `?path=` 指定目标目录，保留文件夹结构） |
| `POST` | `/workspace/{userId}/files` | 单文件上传 |
| `POST` | `/workspace/{userId}/files/create` · `/files/dir` | 新建文件 / 目录 |
| `POST` | `/workspace/{userId}/files/move` | 移动 / 重命名 |
| `DELETE` | `/workspace/{userId}/files?path=` | 删除文件 / 目录 |
| `GET` | `/workspace/{userId}/files` · `/tree?depth=` | 目录列表 / 文件树 |
| `GET` / `HEAD` | `/workspace/{userId}/file?path=` | 读取 / 下载 / 内联预览（`download` · `inline` · `raw`） |
| `POST` | `/workspace/{userId}/exec` | 在工作区中执行命令 |
| `GET` | `/workspace/{userId}/suggestions` | 新对话个性化建议 |
| `DELETE` | `/workspace/{userId}/threads/{threadId}` · `/threads` | 删除单个 / 清空会话 |
| `POST` | `/admin/workspace/upgrade` | 升级工作区镜像（需 `x-admin-token`） |

## 备注

- **AG-UI 历史**（供 `agent/connect` 回放）保存在**内存**中，重启后重置。
  每用户的*会话*文本持久化到各工作区的 `conversations.jsonl`。
- 旧的 Node/Mastra 后端已移除；前端未改动，与 AG-UI 单路由契约保持完全兼容。
