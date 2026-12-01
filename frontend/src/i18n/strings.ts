export const chatStrings = {
  actions: {
    copy: "复制",
    menu: "更多操作",
    menuTooltip: "更多",
    regenerate: "重新生成",
    thumbsDown: "回答不佳",
    thumbsUp: "回答良好",
  },
  assistant: {
    avatarAlt: "助手",
    avatarFallback: "AI",
  },
  composer: {
    attach: "添加文件",
    model: "模型",
    removeAttachment: "移除附件",
    send: "发送消息",
    stop: "停止生成",
  },
  conversation: {
    scrollToBottom: "滚动到底部",
  },
  disclaimer: "AI 可能会出错，请核实重要信息。",
  loading: {
    pending: "正在加载回复",
    thinking: "思考中...",
  },
  question: {
    answeredPrefix: "已选择：",
    customLabel: "其他答案",
    customPlaceholder: "输入其他答案…",
    dismiss: "关闭",
    fallback: "请选择",
    noAnswer: "用户未作答（已跳过或离开）",
    noOption: "用户未选择任何选项",
    send: "发送",
    skip: "跳过",
  },
  reasoning: {
    collapse: "收起",
    expandAll: "展开全文",
    fallback: "思考过程",
    streaming: "思考中...",
    stepLabel: "思考",
    thoughtFor: (seconds: number) => `思考了 ${seconds} 秒`,
  },
  source: {
    sources: (count: number) => `${count} 个来源`,
  },
  threads: {
    clearAll: "清空",
    clearAllBody: (count: number) => `将删除全部 ${count} 个历史会话，此操作无法撤销。`,
    clearAllConfirm: "清空",
    clearAllTitle: "清空全部会话？",
    cancel: "取消",
    delete: "删除",
    deleteBody: (title: string) => `将删除会话「${title}」，此操作无法撤销。`,
    deleteTitle: "删除这个会话？",
  },
  tool: {
    approvalNeeded: "需要审批：",
    approve: "批准",
    args: "参数",
    failed: "工具失败：",
    reject: "拒绝",
    result: "结果",
    running: "正在运行工具：",
    toolCalls: (count: number) => `${count} 个工具调用`,
    used: "使用了工具：",
  },
} as const;

export type ChatStrings = typeof chatStrings;
