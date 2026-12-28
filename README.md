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

协调器优先复用已有材料。调研指定本地文档时优先同批直接读取，指定网址优先直接抓取。路径不明时可补载文件检索工具。独立的只读查询可在同一轮并行发出，复杂路线图和需要筛选大量资料的调查可委派给专职智能体。委派结果通过同一条 AG-UI 流返回。

每轮只自动载入本次消息中前 5 个不同的 `@文件` 或目录。追问时，协调器可以从历史消息中找到路径，按需读取。输入 `/技能名` 时直接载入该技能的说明，查询可用技能时才加载清单。

聊天框的思考强度默认选「自动」，已保存的手动档位优先。自动档按本轮请求、附件和技能说明的长度及任务类型，在关闭、低和中之间选择，不额外请求模型。API 调用方可发送 `thinkingEffort="auto"` 启用自动选择，省略配置时保留模型服务的默认行为。自动模式在每批工具成功返回后重新评估下一次请求。完整的短文档检索、简单字段提取可降低思考强度，已核验合计或写入、交付等操作完成后可关闭思考。遇到错误、结果不完整或分析任务时保留原档位，手动选择始终不变。完成事件的 `budgetChanges` 记录调整次数。

协调器根据本轮请求、激活技能和同一工作区同一会话最近两轮用过的工具选择 Schema。明确切换话题时停止沿用旧工具。缺少工具时可用 `load_tools` 按 `files`、`web`、`state` 或 `skills` 分组补载，同一轮可叠加，省略分组时加载全部。筛选不改变权限、审批和运行时参数校验。

项目检索覆盖每一份已索引的短文本、版本有效且没有降级时，返回 `allIndexedText`。协调器优先使用原文直接回答，需要额外证据时仍可补载工具。追问沿用同项目已验证的引用，`completeHits` 与 `projectContext` 分别记录完整命中和引用复用。

对涉及上一轮成品的继续编辑或交付，协调器在同工作区和会话内核对文件与归档版本的内容。小文件内容匹配时可复用，交付仅传递路径及核对状态。明确复核、重新读取或文件已变化时跳过。完成事件中 `reusedOutput` 标记成品复用。

协调器识别明确的只读请求和只交付现有文件的请求后，按只读工具列表限制本轮执行器。历史工具和 `load_tools` 均不能恢复写入、命令执行或委派能力。允许通过 `present_files` 归档并交付现有文件。完成事件的 `metadata.readOnlyTurn` 记录是否启用。识别依赖请求措辞，要求先生成或修改再交付时仍需写入权限。

调研时，模型输入可只保留带标签的网页文首字段和摘要片段。缺少所需字段、要求分析正文、再次获取节选过的页面时保留正文。同一请求内同一地址扩展读取时，已提供的完整前缀逐字一致才改为只追加差异。原始工具记录保留完整返回值。仅需把已有结论整理成文件且缓存资料已核验时，优先提供写入工具，缺少依据可再补载。

对于较长且高度重复的纯文本对话，协调器保留最近的完整消息，将更早的消息按 80 条分块。对同一角色的重复记录比较原文片段代号和模板加差异值的估算成本，保留数字、顺序和角色。仅在该块长度缩短至少 14% 时采用。追加对话可复用已完成的块，按工作区、会话、位置和内容校验。生成摘要前也会先尝试用模板压缩重复记录，以减少早期消息被截断的风险。超过摘要阈值时，已摘要的历史未变且新增内容较短，可先保留最多 6 条增量消息，延后更新摘要。

对话压缩后，协调器按当前问题补充最多 4 段相关用户原文，每段最多 400 字符。提问指明项目和字段时，会从较早的用户消息中提取明确变更，按字段保留最近值，最多 16 项。追问“其余不变”时可沿用上一条用户问题的项目。该机制依赖项目名与更新措辞，当前消息优先。检索聊天记录时优先匹配完整短语，未命中时可用多个空格分隔的关键词查找。

对明确的文件修改、重读、清单更新等请求，协调器会核对本轮工具结果。如果模型缺少依据就声称完成，且尚未尝试写入等操作、未被拒绝，协调器最多追加一次核验请求。完成事件的 `metadata.operationRetry` 标记该次重试。核验依赖措辞和工具返回状态，无法保证每个文件的内容与计算均正确。

核验期间，模型发出工具调用时可提前显示简短的下一步计划，完成声明仍等工具结果。只要求返回结果时省略核验计划。明确的加减乘算式若仅回答数字，协调器会用十进制运算复算并纠正错误。

计算器使用 64 位有效数字的十进制运算。一次 `calculator` 可在 `expression` 中用分号连接最多 32 条赋值，例如 `subtotal=3*4.15;total=subtotal*1.05;boxes=ceil(total/5)`。变量仅在本次调用内可用，支持 `ceil`、`floor`、`min`、`max` 和 `round(x, 位数)`（十进制四舍五入），允许用旧值更新同名变量，末尾可列出所需变量名或一个汇总算式。也可用静态标签列出已有变量，返回值仍按变量名组织。单式仍返回 `result`，多条赋值按名称返回 `results`。明确要求输出 JSON 并四舍五入到分或指定位数时，协调器对照本轮计算结果核验顶层数值，采用四舍五入法，恰在中点时向远离零的方向舍入。缺少依据且可安全重试时最多补算一次，仍无法核实就返回错误。完成事件的 `metadata.roundingRetry` 记录补算次数。输出字段与已计算的变量同名时须逐项匹配，其他数值仍按本轮结果集合核对。此检查无法判断业务公式和字段是否完整。

当用户明确要求仅返回 JSON 时，协调器在发送正文前检查语法，拒绝重复键和非标准数字，去掉最外层代码围栏，保留原始数字精度。指定以“值|次数”报告文件读取时，按成功返回内容的读取次数规范化，默认仅输出结果行。用户要求解释或存在失败提示时保留相关说明。格式无法修正且没有尝试写入等操作或被拒绝时，最多追加一次不提供工具的排版请求，与其他核验共享一次重试。完成事件通过 `formatNormalized` 和 `formatRetry` 分别记录本地格式调整及排版重试。该检查不覆盖任意 JSON Schema 或自由文本。

调研已提供的网址、本地文件或项目资料时，优先提供对应的读取和检索工具，缺少工具仍可补载。提示模型并行获取相互独立的资料。只查文首元数据时，建议先读取 2,400 个字符，证据不足再扩大范围。

列名、源路径和输出路径明确的简单 CSV 分组求和会在本轮完整读取源表后计算各组总和。协调器通过 `write` 或 `edit` 写入汇总表前会核对源表是否变化、每组是否唯一及数值是否正确，若用户明确指定了两列表头，整表写入的各组齐全且仅合计有误，则按源表用十进制重新计算，保留组序，复验后再写入。其他不符仍返回差异并阻止写入。完成事件通过 `calculationChecks`、`calculationMismatches`、`calculationCorrections` 记录校验、发现偏差、写前纠正次数。带过滤条件、复杂公式、分页大表和命令生成的文件不在自动校验范围内。

当连续三次出现相同的工具调用序列和结果（每个周期 1 至 4 个模型步骤）时，下一次模型请求不再提供工具，要求模型汇总已有证据并说明缺口。当用户明确要求对指定路径重复读取 4 到 24 次时，连续成功的单文件读取可按要求继续，超出次数后重新触发保护。条件重试、工具报错和写入仍沿用默认保护。协调器的 `metadata.toolLoopStopped` 标记本轮是否触发。模型上下文中的重复网页、相同搜索片段和相同项目引用会去重，变更后的内容及不同出处保留。

如果模型成功写入同一路径的相同内容两次，中间没有发现该文件变化，且最后一批没有其他进展，协调器将停止工具循环。明确要求重复写入时保留原有循环检查。工具请求累计达到 8 次且连续 3 批没有新结果时，也会转为只生成答复。预算从 24 次起，根据独立结果数和指定重复读取次数增加，最多 64 次或 26 批。完成一批后才检查预算，不会取消已经执行的操作。完成事件通过 `metadata.toolStopReason` 记录停止原因。

追问引用上一轮资料时，协调器按会话、工作区、上轮明确提及的文件路径和文件版本核对，最多复用 4 份完整短文本，每份含行号最多 1,200 字符。明确重读或资料变化时跳过。在项目追问中也可以按上轮回答中的项目引用链接复用版本未变的短索引原文。如果上一条回答已包含路径和全文，或仅需把列明全部来源的结论整理成文件，则跳过重复注入。待注入资料估算超过 1,000 token 时整组跳过，仍可按需调用工具。资料以历史参考内容提供，若本轮工具再次返回相同正文，模型上下文只保留指向原文的提示。完成事件的 `metadata.contextPages` 记录复用的资料数。

对于明确按独立复测时限筛选、按月价乘月数加一次性费用比最低价的请求，协调器支持一份月价 CSV 和两份短文本（复核、费用）。满足字段完整、计费期一致、复测值唯一、最低价无并列等条件时，以十进制复算每家总价及差额。另支持按单一状态筛选 CSV、只报金额的请求。将结果写入报告或纯数字文件前，会用原始资料重新计算，并在写入前比对文件字节。命中该校验路径时，最终正文和落盘内容以核验结果为准，无法核验时拒绝写入。未匹配的请求沿用普通工具流程。此机制没有覆盖任意定价条款、自由文本或所有跨轮结论。

单项数字配置的精确替换成功后，若用户没有要求进一步操作，协调器可直接确认实际替换的值。单文件交付要核对卡片与已保存版本的成果 ID。满足条件时省去最后一次模型请求。运行结束事件中的 `quoteVerified`、`reportVerified`、`amountVerified`、`editComplete`、`deliveryComplete` 分别记录报价复算、核验报告写入、筛选合计、精确修改确认和交付回执。

回传给模型时，文件读取保留全部行号、原文与分页提示，搜索匹配用紧凑的列式表示，组件结果省略调用参数中已有的 HTML。聊天界面、文件交付卡片和 TODO 快照继续使用原始工具结果。

同一工作区、同一会话跨轮读取相同路径和分页时，检查设备、文件编号、大小、修改和状态变更时间。只有版本匹配才复用 60 秒内的成功结果。进程内最多缓存 128 页，每页正文不超过 32,768 字符。命中依然产生工具调用和结果，完成事件的 `metadata.crossTurnHits` 记录跨轮命中次数。网页和搜索结果不跨轮复用。

单次运行内，协调器和子任务可复用同一工作区内的只读结果。相同路径和分页的 `read` 核对文件版本后最多复用 60 秒，在线搜索和页面内容最多复用 30 秒。`glob`、`grep` 与 `project_search` 只合并并发中的相同查询。写入、执行命令、审批和交互不会被跳过。完成事件的 `metadata.reusedToolCalls` 记录复用次数，每个调用仍有独立结果。

## 工具集

| 工具 | 说明 |
| --- | --- |
| `exec` | 在用户工作区容器中执行 bash 命令（约 20 秒超时） |
| `read` / `write` / `edit` / `glob` / `grep` | 工作区文件访问（路径安全、分页） |
| `webSearch` / `fetchWeb` | 实时联网搜索 + 网页抓取 |
| `date` / `unit` / `calculator` | 时间、单位换算、算术 |
| `userMemory` | 保存 / 召回 / 删除用户长期画像（`USER.md`） |
| `todo` | 管理 `TODO.md`。创建或更新时用 `updates` 一次提交多项状态和文字变更，序号从 1 开始，整批校验通过后写入 |
| `planTask` / `researchTask` | 委派给规划器 / 分析师专职智能体 |
| `subtasks` | 为独立子任务派生 2–5 个并行工作者子智能体 |
| `domain_search` | 最多并行检索 5 个不同查询，按域名筛选来源，离线摘要单独标记 |
| `conversation_search` | 搜索用户自己的历史会话 |
| `project_search` | 检索当前项目资料并返回引用位置，仅项目会话可用 |
| `list_skills` / `get_skill` / `save_skill` | 列出可调用的技能、读取或保存个人技能 |
| `browser` | 打开和操作网页，查看截图、页面文本和控制台 |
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
| `CORTEX_PROJECT_DB` | | 项目与会话索引，默认与认证库同目录，文件名为 `projects.db`，须放在工作区之外 |
| `CORTEX_ARTIFACT_DB` | | 成果库 SQLite 文件，默认与认证库同目录，文件名为 `artifacts.db`，须放在工作区之外 |
| `CORTEX_ARTIFACT_FILE_MB` | | 单个文件的归档上限，默认 50 MB |
| `CORTEX_ARTIFACT_USER_MB` | | 每位用户的归档内容容量，默认 1024 MB，相同内容只计算一次 |
| `CORTEX_TASK_DB` | | 任务 SQLite 文件，默认与认证库同目录，文件名为 `tasks.db` |
| `CORTEX_TASK_CONCURRENCY` | | 同时运行的任务上限，默认 4。等待授权或回答的任务也占用名额 |
| `CORTEX_WS_IMAGE_VERSION` | | 工作区容器镜像版本（默认 `v3`） |
| `CORTEX_ADMIN_TOKEN` | 仅 `/admin/*` | `/admin/*` 路由必需的令牌 |
| `CORTEX_COMPACT_AT` | | 压缩触发阈值；`0` = 自动（检测到的上下文窗口的 80%） |

### 项目空间

从侧栏「项目空间」进入 `/projects`，新建项目并填写共享说明。在项目内点击「新建会话」，即可使用项目文件、长期记忆和成果版本。每个会话保留独立的消息记录，Agent 可按需检索同项目的其他会话。项目说明会加入后续运行的上下文。

- 每个项目仅创建者可访问。项目有独立的工作目录，按需启动 Docker 容器。技能仍按账号管理。
- 个人工作区和已有会话保持原样。清空个人会话会保留项目会话。归档仅调整项目列表，可在「已归档」中恢复。
- 聊天附件保留中文文件名，同名文件会另存到 `uploads/`。文件树的批量删除和移动始终操作发起时的工作区，即使中途切换页面。
- 浏览器按账号保存个人会话的标题、摘要和置顶状态。升级遇到旧版共享缓存时，从当前账号的服务端记录末尾 8 MiB 重建最多 200 个个人会话。旧缓存无法确认归属，自定义标题和置顶状态不会迁移。服务端对话记录保留。
- 备份时一并保存项目索引、工作目录、成果库和任务数据库，以保留项目与会话的对应关系。

### 项目知识库

在项目页上传文档，选择项目文件并点击「添加到知识库」。可直接检索原文、下载来源文件，也可在项目会话中让 Agent 调用 `project_search`，按文件名、片段编号和 PDF 页码引用资料。链接指向当前文件。文件更改后旧片段停止参与检索，点击「刷新」后重新索引。移除索引会保留原文件。已删除文件的索引记录需在知识库手动移除。

- 支持文本型 PDF、DOCX 正文及表格，以及 UTF-8 编码的 MD、TXT、CSV 和 JSON。扫描件需先做 OCR。单文件沿用归档大小限制，最多 200 个片段，PDF 最多 300 页。
- 索引保存在 `CORTEX_PROJECT_DB`，默认本地关键词检索。检索片段会作为上下文交给会话模型。
- 如需语义检索，同时配置 `CORTEX_EMBED_URL`（完整的 OpenAI 兼容 embeddings 接口地址）与 `CORTEX_EMBED_MODEL`，可选 `CORTEX_EMBED_KEY`。启用后索引时会向该服务发送文档片段，检索时发送查询。模型变化后需要重新索引。查询时服务不可用将回退到关键词检索，建索引失败可在服务恢复后重试。

### 成果库与文件历史

侧栏「成果库」对应 `/artifacts`。每位用户按工作区相对路径管理文件，支持搜索、分类和按版本下载。任务中心的执行记录可查看该次运行关联的版本。归档从启用功能时开始，已有文件可在工作区预览栏点击「保存到成果库」。

- Agent 通过 `write`、`edit` 写入的普通文件，以及 `present_files` 明确交付的本地文件会自动归档。临时目录只收录明确交付或手动保存的文件。隐藏文件和内部会话记录不会归档。
- 重复保存相同内容不新增版本。文件树批量上传覆盖已归档路径会记录新版本。终端命令和外部程序直接写入的每次修改不会自动记录，需要手动保存或由 Agent 调用 `present_files`。
- 聊天卡片会打开本轮最后交付的归档版本，下载也使用同一版本。移除归档后，带归档标识的卡片会提示版本不可用。未归档的卡片和不带版本信息的旧消息只能打开工作区当前文件。
- 小型文本和图片支持版本预览。UTF-8 文本可对比相邻版本，单版限制为 128 KB、2000 行。其他格式可下载原始归档。
- 恢复会写回原路径，保留已有版本，并先备份工作区中尚未归档的内容。归档容量不足时会拒绝覆盖。移除归档会删除该路径的全部快照，保留工作区文件。工作区文件删除、重命名或会话删除不会自动移除快照。
- 请对成果库数据库使用与认证库相同的持久化和访问控制。归档配额与工作区配额分别计算。同一账号的个人区与各项目共享归档配额，相同内容只计一次，版本访问权限仍按工作区隔离。旧库首次访问时会读取项目索引并迁移配额归属。

### 后台任务与恢复

在侧栏打开「任务中心」或访问 `/tasks`。任务提交后可以关闭页面，再次打开会话即可接入正在执行的任务。任务中心展示当前用户的活动任务和最近 500 条结束记录。展开记录可查看最近 100 个排队、工具调用和等待确认事件。完成、失败和中断通知保存在站内，重新登录后也可查看未读通知。

部署时使用单个 Uvicorn worker，并启用 ASGI lifespan。调度器通过文件锁独占本机任务库。同一数据库不支持多个后端实例同时调度。将数据库所在目录挂载到持久卷，限制为服务账号访问。排队期间会暂存请求内容，调度开始后清空请求字段，保留任务标题、状态、时间和工具名等摘要。删除会话会停止相关任务并清除其任务记录。

服务重启后，仍在队列中的任务会自动恢复。已进入执行或等待确认的任务标为「已中断」，以免重复执行已有副作用的操作。请先检查工作区及外部系统中的结果，再决定是否重新提交。

重新生成时，提交写入前停止会保留原回复。写入已经开始时，停止请求会等待保存结果。保存成功的任务显示为已完成，保存失败则保留原回复并报告失败。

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
| `GET` | `/workspace/me/threads` | 当前账号的近期个人会话摘要 |
| `GET` | `/agent/artifacts/preview/{version}?path=…&artifactId=…` | 读取指定版本的预览信息，项目文件附加 `project` 参数 |
| `GET` / `HEAD` | `/agent/artifacts/{id}` · `/agent/artifacts/{id}/pdf` | 下载归档、受限内联预览或转换 Office 归档为 PDF |
| `DELETE` | `/workspace/{userId}/threads/{threadId}` · `/threads` | 删除单个 / 清空会话 |
| `POST` | `/admin/workspace/upgrade` | 升级工作区镜像（需 `x-admin-token`） |

## 备注

- **AG-UI 历史**在内存中缓存。服务重启后，`agent/connect` 从各工作区的 `conversations.jsonl` 重建问答和文件交付卡片。
- 旧的 Node/Mastra 后端已移除；前端未改动，与 AG-UI 单路由契约保持完全兼容。
