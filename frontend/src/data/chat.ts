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

/** A workspace file the assistant created or modified during a reply. */
export type ChatMessageFile = {
  /** Display name — the base name of the path. */
  name: string;
  /** Workspace-relative path; clicking opens it in the preview panel. */
  path: string;
};

/**
 * Files touched by a reply, shown as a clickable list beneath the answer
 * (mirrors ChatMessageSourceGroup). Collected across the whole run's tool
 * calls (write/edit), like sources are.
 */
export type ChatMessageFileGroup = {
  label: string;
  files: readonly ChatMessageFile[];
};

export type ChatMessageAttachment = {
  mimeType?: string;
  name: string;
  src?: string;
};

export type ChatAssistantStatus = "complete" | "streaming";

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
  /** Rich markdown body for assistant messages. */
  markdown?: string;
  /**
   * True for the reply's tail streaming message — the single one allowed to
   * show the ChatLoader.Dots "working" indicator (others stay dot-free so a
   * long multi-tool run doesn't stack duplicated dot rows).
   */
  live?: boolean;
  reasoning?: ChatMessageReasoning;
  showAvatar?: boolean;
  sourceGroup?: ChatMessageSourceGroup;
  fileGroup?: ChatMessageFileGroup;
  status?: ChatAssistantStatus;
  text?: string;
  /**
   * Wall-clock bounds (epoch ms) of the RUN this block belongs to — the whole
   * task, from the first model token to the last tool result. An unset
   * `runEndedAt` means the run is still going (the row ticks live). Plain
   * numbers, not an object: `toUiMessages`' entry reuse compares fields by
   * reference on every streaming token.
   */
  runStartedAt?: number;
  runEndedAt?: number;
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

export const CHAT_NAV_ITEMS: readonly ChatNavItem[] = [
  {href: "/new", icon: SquarePlus, id: "new", label: "新建对话"},
  {href: "/library", icon: CopyPicture, id: "library", label: "资料库"},
  {href: "/explore", icon: Compass, id: "explore", label: "探索"},
] as const;

// Models selectable in the composer — must mirror the backend registry
// (cortex/config.py MODEL_CHOICES); the id is sent to the backend as the
// run's `model`. First entry = the deployment default (backend env MODEL_NAME).
export const CHAT_MODELS: readonly ChatModel[] = [
  {id: "qwen3.8-27b", label: "qwen3.8-27b"},
] as const;

/**
 * Provider thinking-effort levels (must mirror the backend registry
 * cortex/config.py THINKING_EFFORT_CHOICES). These are the WIRE values sent
 * as the run's `thinkingEffort` when thinking is on. sglang accepts
 * low/medium/xhigh and rejects anything else with a 400.
 */
export type ThinkingEffort = "low" | "medium" | "xhigh";

/**
 * The composer's thinking picker ids: the provider's three effort levels plus
 * "off" (disables reasoning via enableThinking=false). The ids ARE the wire
 * effort values — no translation needed.
 */
export type ThinkingMode = "off" | ThinkingEffort;

export type ChatThinkingMode = {
  id: ThinkingMode;
  label: string;
  /** One-line guidance shown under the label in the dropdown. */
  description: string;
};

// Labels/descriptions are display-only; the ids are the wire effort values
// sent to the backend ("off" disables thinking instead of sending an effort).
export const CHAT_THINKING_MODES: readonly ChatThinkingMode[] = [
  {id: "xhigh", label: "超高", description: "适用于质量至关重要的复杂任务"},
  {id: "medium", label: "中", description: "适用于常见任务（默认）"},
  {id: "low", label: "低", description: "适用于需要快速响应且思考量极少的场景"},
  {id: "off", label: "关闭", description: "完全禁用思考"},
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
