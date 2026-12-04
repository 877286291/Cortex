import type {ToolPartState} from "@heroui-pro/react/chat-tool";
import type {ComponentType} from "react";

import {Compass, CopyPicture, SquarePlus} from "@gravity-ui/icons";

/** Default avatar used wherever no per-user photo exists (sidebar, assistant messages). */
export const DEFAULT_AVATAR = "https://heroui-assets.nyc3.cdn.digitaloceanspaces.com/avatars/blue-light.jpg";

export type ChatNavItemId = "new" | "library" | "explore";

export type ChatNavItem = {
  id: ChatNavItemId;
  icon: ComponentType<{className?: string}>;
  label: string;
  /**
   * Route to navigate to (relative to the template base path) when the item is clicked.
   */
  href: string;
  shortcut?: string;
};

export type ChatModel = {
  id: string;
  label: string;
};

export type ChatSearchMode = {
  id: string;
  label: string;
};

export type ChatMessageImage = {
  alt: string;
  src: string;
};

export type ChatMessageReasoningStep = {
  content: string;
  label: string;
};

export type ChatMessageReasoning = {
  defaultExpanded?: boolean;
  /**
   * True while the card's steps can still grow (the merged "意图说明" card of
   * an in-flight run — one more step lands per ReAct turn). Drives the scroll
   * behavior: opening the card lands on the newest step, and the box follows
   * new steps while the user is at the tail.
   */
  growing?: boolean;
  steps: readonly ChatMessageReasoningStep[];
  trigger: string;
};

/**
 * ToolPartState + "requires-question": the agent asked a multiple-choice
 * question (askUserQuestion) and is blocked until the user picks an option.
 * Rendered by a custom option card, not ChatTool.
 */
export type ToolUiState = ToolPartState | "requires-question";

export type ChatMessageTool = {
  argsText?: string;
  errorText?: string;
  input?: unknown;
  output?: unknown;
  state: ToolUiState;
  /** AG-UI toolCallId — needed to resolve approvals (Approve/Reject) and questions. */
  toolCallId?: string;
  toolName: string;
};

export type ChatMessageToolGroup = {
  active?: boolean;
  label: string;
  tools: readonly ChatMessageTool[];
};

export type ChatMessageSource =
  | {
      description?: string;
      sourceType: "url";
      title?: string;
      url: string;
    }
  | {
      sourceType: "document";
      title: string;
    };

export type ChatMessageSourceGroup = {
  label: string;
  sources: readonly ChatMessageSource[];
};

export type ChatMessageAttachment = {
  mimeType?: string;
  name: string;
  src?: string;
};

export type ChatAssistantStatus = "complete" | "skeleton" | "streaming";

export type ChatMessage = {
  id: string;
  role: "assistant" | "user";
  actions?: "full" | "minimal";
  attachments?: readonly ChatMessageAttachment[];
  avatar?: {
    alt?: string;
    fallback?: string;
    src?: string;
  };
  image?: ChatMessageImage;
  /** Rich markdown body for assistant messages. */
  loaderLabel?: string;
  markdown?: string;
  listItems?: string[];
  /**
   * True for the reply's tail streaming message — the single one allowed to
   * show the ChatLoader.Dots "working" indicator (others stay dot-free so a
   * long multi-tool run doesn't stack duplicated dot rows).
   */
  live?: boolean;
  reasoning?: ChatMessageReasoning;
  showAvatar?: boolean;
  sourceGroup?: ChatMessageSourceGroup;
  sources?: readonly ChatMessageSource[];
  status?: ChatAssistantStatus;
  text?: string;
  toolGroup?: ChatMessageToolGroup;
  tools?: readonly ChatMessageTool[];
};

export type ChatThread = {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  /** Pinned conversations float above the rest in the sidebar list. */
  pinned?: boolean;
  modelId: string;
  searchModeId: string;
  user: {
    avatar: string;
    email: string;
    name: string;
  };
  messages: readonly ChatMessage[];
};

/** Library preset -> starts a fresh chat with this prompt. */
export type LibraryItem = {
  id: string;
  title: string;
  description: string;
  updatedAt: string;
  tags: readonly string[];
  prompt: string;
};

export type ExplorePrompt = {
  id: string;
  title: string;
  description: string;
};

export type ExploreCategory = {
  id: string;
  title: string;
  subtitle: string;
  prompts: readonly ExplorePrompt[];
};

export const CHAT_NAV_ITEMS: readonly ChatNavItem[] = [
  {href: "/new", icon: SquarePlus, id: "new", label: "新建对话"},
  {href: "/library", icon: CopyPicture, id: "library", label: "资料库"},
  {href: "/explore", icon: Compass, id: "explore", label: "探索"},
] as const;

// The backend serves one configured model (see /opt/Cortex/.env MODEL_NAME).
export const CHAT_MODELS: readonly ChatModel[] = [{id: "cortex", label: "qwen3.8-27b"}] as const;

export const CHAT_SEARCH_MODES: readonly ChatSearchMode[] = [
  {id: "deep-search", label: "深度搜索"},
  {id: "quick-search", label: "快速搜索"},
] as const;

export const SUGGESTED_PROMPTS: readonly string[] = [
  "把本周的产品与设计进展总结成一份可直接发给团队的周报。",
  "把一份粗略的产品简报变成带负责人和截止日期的上线检查清单。",
  "在工作区里跑一下 `ls -la`，然后告诉我有哪些文件。",
  "搜索一下 Rust 2024 相比 2021 的主要变化，整理成要点。",
  "起草一份每周 1:1 议程，聚焦阻碍问题和增长目标。",
  "对比三种定价模型，为按用量计费的 SaaS 推荐一种。",
] as const;

export const LIBRARY_ITEMS: readonly LibraryItem[] = [
  {
    description: "工具调用与工作区文件操作的真实对话演示。",
    id: "lib-pro-ai-showcase",
    prompt: "向我演示你能做什么：先列出你的工具清单，然后在工作区创建一个 hello.md 并读回内容。",
    tags: ["演示", "组件"],
    title: "Cortex 能力演示",
    updatedAt: "刚刚",
  },
  {
    description: "适合工作日晚餐的提示词、语气预设和示例。",
    id: "lib-quick-dinners",
    prompt: "我今晚时间不多，有什么快手晚餐推荐吗？食材尽量简单。",
    tags: ["烹饪", "日常"],
    title: "快手工作日晚餐",
    updatedAt: "昨天",
  },
  {
    description: "可复用的软件上线计划框架：对齐、Beta、物料、度量。",
    id: "lib-launch-plan",
    prompt: "帮我起草一份分析仪表盘 Q3 上线的发布计划，按周拆分。",
    tags: ["产品", "GTM"],
    title: "上线计划框架",
    updatedAt: "3 天前",
  },
  {
    description: "面向产品团队的首页定位变体，为挑剔的决策者量身打磨。",
    id: "lib-homepage-copy",
    prompt: "能把我们的首页价值主张改得更具体，更适合产品团队吗？",
    tags: ["营销", "文案"],
    title: "首页定位变体",
    updatedAt: "上周",
  },
  {
    description: "按进展、风险、下一步分组的周报模板，一条即可粘贴使用。",
    id: "lib-weekly-status",
    prompt: "把本周设计和工程的进展总结成一份可直接发给团队的周报。",
    tags: ["团队", "运营"],
    title: "周报模板",
    updatedAt: "上周",
  },
  {
    description: "兼顾成长、阻碍与身心状态的 1:1 议程提示词。",
    id: "lib-one-on-ones",
    prompt: "起草一份每周 1:1 议程，聚焦阻碍问题和增长目标。",
    tags: ["管理"],
    title: "管理者 1:1 议程",
    updatedAt: "本月初",
  },
  {
    description: "按用量、按席位和混合制 SaaS 定价模型对比框架。",
    id: "lib-pricing-models",
    prompt: "对比三种定价模型，为按用量计费的 SaaS 推荐一种。",
    tags: ["商业", "定价"],
    title: "定价模型对比",
    updatedAt: "本月初",
  },
] as const;

export const EXPLORE_CATEGORIES: readonly ExploreCategory[] = [
  {
    id: "work",
    prompts: [
      {
        description: "把零散的进展整理成一份可直接发给团队的周报。",
        id: "explore-work-1",
        title: "帮我写团队周报",
      },
      {
        description: "输出一页包含问题、方案与范围的产品简报。",
        id: "explore-work-2",
        title: "一页纸产品简报",
      },
      {
        description: "为新功能上线起草一份可直接发送的发布说明。",
        id: "explore-work-3",
        title: "功能发布说明",
      },
    ],
    subtitle: "周报、规格说明与规划助手。",
    title: "工作中",
  },
  {
    id: "writing",
    prompts: [
      {
        description: "把一段粗糙的表述改写得更适合挑剔的高管读者。",
        id: "explore-writing-1",
        title: "为高管改写",
      },
      {
        description: "把会议纪要变成紧凑的叙事摘要，含决策和负责人。",
        id: "explore-writing-2",
        title: "会议纪要转叙事",
      },
      {
        description: "用具体、收益导向的措辞打磨面向产品团队的营销文案。",
        id: "explore-writing-3",
        title: "更锋利的营销文案",
      },
    ],
    subtitle: "更清晰、更快、更具体。",
    title: "写作与编辑",
  },
  {
    id: "agent",
    prompts: [
      {
        description: "让助手在你的隔离工作区里执行命令、读写文件。",
        id: "explore-agent-1",
        title: "在工作区里列文件并新建一个 note.md",
      },
      {
        description: "实时联网搜索并带引用地汇总。",
        id: "explore-agent-2",
        title: "搜索最近 AI Agent 框架的进展",
      },
      {
        description: "把复杂任务拆成并行子任务执行。",
        id: "explore-agent-3",
        title: "并行调研三个数据库并给出选型建议",
      },
    ],
    subtitle: "Cortex 代理的工作区、联网与并行能力。",
    title: "代理能力",
  },
] as const;

export type ChatPageKind = "thread" | "new" | "library" | "explore";

export type ChatActivePage =
  | {kind: "thread"; threadId: string}
  | {kind: "new"}
  | {kind: "library"}
  | {kind: "explore"};

export function resolveChatActivePage(pathname: string, basePath: string): ChatActivePage {
  const trimmedBase = basePath.replace(/\/$/, "");
  const raw = pathname.startsWith(trimmedBase) ? pathname.slice(trimmedBase.length) : pathname;
  const relative = raw || "/";
  const firstSegment = relative.replace(/^\//, "").split("/")[0] ?? "";

  if (firstSegment === "new") return {kind: "new"};
  if (firstSegment === "library") return {kind: "library"};
  if (firstSegment === "explore") return {kind: "explore"};

  // Any other first segment is a live thread id (client-generated).
  return firstSegment ? {kind: "thread", threadId: firstSegment} : {kind: "new"};
}
