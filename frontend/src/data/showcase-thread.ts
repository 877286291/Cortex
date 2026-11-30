import {DEFAULT_AVATAR} from "./chat";
import type {ChatThread} from "./chat";

export const SHOWCASE_MARKDOWN = `Here is a concise answer with **markdown** support:

\`\`\`ts
export type ChatStatus = "ready" | "streaming" | "submitted";
\`\`\`

- Presentation-only Pro components
- Your app owns the message array and SDK wiring
- Compose \`ChatMessage\`, \`Markdown\`, and \`ChainOfThought\` explicitly`;

export const SHOWCASE_THREAD: ChatThread = {
  id: "pro-ai-showcase",
  messages: [
    {
      id: "showcase-1",
      role: "user",
      text: "带我看看 HeroUI Pro 的 AI 聊天组件。",
    },
    {
      id: "showcase-2",
      loaderLabel: "思考中...",
      role: "assistant",
      status: "streaming",
      text: "思考中...",
    },
    {
      id: "showcase-3",
      role: "user",
      text: "给我看看推理过程、Markdown 和代码高亮。",
    },
    {
      actions: "full",
      avatar: {
        alt: "Assistant",
        fallback: "AI",
        src: DEFAULT_AVATAR,
      },
      id: "showcase-4",
      markdown: SHOWCASE_MARKDOWN,
      reasoning: {
        defaultExpanded: false,
        steps: [
          {
            content:
              "Reviewed the Pro demos for Markdown block memoization and Shiki-powered CodeBlock rendering.",
            label: "搜索",
          },
          {
            content:
              "Mapped reasoning UI to ChainOfThought and loading states to TextShimmer plus ChatLoader.",
            label: "规划",
          },
        ],
        trigger: "思考了 4 秒",
      },
      role: "assistant",
      showAvatar: true,
    },
    {
      id: "showcase-5",
      role: "user",
      text: "给我看看工具调用——流式、分组和审批。",
    },
    {
      id: "showcase-5b",
      role: "assistant",
      toolGroup: {
        label: "2 个工具调用",
        tools: [
          {
            argsText: '{"query":"HeroUI Pro chat components"}',
            output: {hits: 12, top: "ChatTool"},
            state: "output-available",
            toolName: "searchDocs",
          },
          {
            argsText: '{"path":"/components/chat-tool"}',
            output: {title: "ChatTool", words: 420},
            state: "output-available",
            toolName: "fetchPage",
          },
        ],
      },
    },
    {
      id: "showcase-5c",
      role: "user",
      text: "如果工具需要审批呢？",
    },
    {
      id: "showcase-5d",
      role: "assistant",
      tools: [
        {
          argsText: '{"to":"team@acme.com","subject":"Launch update"}',
          state: "requires-action",
          toolName: "sendEmail",
        },
      ],
    },
    {
      id: "showcase-6",
      role: "user",
      text: "回复等待期间的骨架加载器长什么样？",
    },
    {
      id: "showcase-6b",
      loaderLabel: "正在加载回复",
      role: "assistant",
      status: "skeleton",
    },
    {
      id: "showcase-7",
      role: "user",
      text: "再给我看看媒体附件和精简操作栏。",
    },
    {
      actions: "minimal",
      id: "showcase-8",
      image: {
        alt: "组件架构图占位图",
        src: "https://heroui-assets.nyc3.cdn.digitaloceanspaces.com/images/egg.webp",
      },
      avatar: {
        fallback: "AI",
        src: DEFAULT_AVATAR,
      },
      role: "assistant",
      showAvatar: true,
      text: "Assistant messages can include media and a minimal action set beneath the body.",
    },
    {
      id: "showcase-9",
      role: "user",
      text: "给我看看引用来源和文件附件。",
    },
    {
      attachments: [
        {
          mimeType: "image/png",
          name: "dashboard-wireframe.png",
          src: "https://heroui-assets.nyc3.cdn.digitaloceanspaces.com/images/egg.webp",
        },
      ],
      id: "showcase-9b",
      role: "user",
      text: "你能从这个线框图里看出什么？",
    },
    {
      id: "showcase-9c",
      role: "assistant",
      sourceGroup: {
        label: "3 个来源",
        sources: [
          {
            description: "HeroUI Pro ships presentation-only AI chat compounds for React.",
            sourceType: "url",
            title: "HeroUI Pro",
            url: "https://heroui.com",
          },
          {
            description: "Slot-based styling utilities used across Pro components.",
            sourceType: "url",
            title: "Tailwind Variants",
            url: "https://tailwind-variants.org",
          },
          {
            sourceType: "document",
            title: "design-system-audit.pdf",
          },
        ],
      },
      text: "The wireframe follows a familiar dashboard shell with a persistent sidebar, top bar, and a scrollable content region for cards and charts.",
    },
  ],
  modelId: "gpt-5.4",
  preview:
    "Markdown、思维链（ChainOfThought）、ChatTool、引用来源、附件、加载器和消息操作演示线程。",
  searchModeId: "deep-search",
  title: "Pro AI 组件演示",
  updatedAt: "刚刚",
  user: {
    avatar: "https://heroui-assets.nyc3.cdn.digitaloceanspaces.com/avatars/blue-light.jpg",
    email: "darnell@email.com",
    name: "Darnell Howe",
  },
};
