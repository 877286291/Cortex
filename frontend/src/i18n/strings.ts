export const chatStrings = {
  actions: {
    copy: "复制",
    edit: "编辑",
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
    webSearch: "联网搜索",
    autoApprove: "自动授权命令",
    autoApproveOn: "已开启自动授权",
    dropFiles: "松开以添加文件",
    model: "模型",
    thinking: "思考",
    placeholder: "描述你想解决的问题，/ 调用技能，@ 引用文件",
    removeAttachment: "移除附件",
    send: "发送消息",
    skillsMenu: {
      custom: "我的",
    },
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
    fallback: "思考过程",
    streaming: "思考中...",
    stepLabel: "思考",
    thoughtFor: (seconds: number) => `思考了 ${seconds} 秒`,
  },
  run: {
    /** Ticks while the task (model turns + tool calls) is still running. */
    running: (label: string) => `已运行 ${label}`,
    /** Final duration, shown once the run finished. */
    elapsed: (label: string) => `耗时 ${label}`,
  },
  preamble: {
    trigger: "意图说明",
    step: (n: number) => `步骤 ${n}`,
  },
  source: {
    sources: (count: number) => `${count} 个来源`,
  },
  file: {
    label: "生成的文件",
  },
  taskPanel: {
    allDone: "全部任务已完成",
    progress: (done: number, total: number) => `已完成 ${done}/${total}`,
    title: "任务列表",
  },
  threads: {
    clearAll: "清空",
    clearAllBody: (count: number) => `将删除 ${count} 个个人会话，项目会话会保留。此操作无法撤销。`,
    clearAllConfirm: "清空",
    clearAllTitle: "清空个人会话？",
    cancel: "取消",
    delete: "删除",
    deleteBody: (title: string) => `将删除会话「${title}」，此操作无法撤销。`,
    deleteTitle: "删除这个会话？",
    moreActions: "会话操作",
    pin: "置顶",
    pinnedGroup: "已置顶",
    rename: "重命名",
    renamePlaceholder: "输入新名称",
    renameTitle: "重命名会话",
    renameSave: "保存",
    unpin: "取消置顶",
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

/**
 * Human duration for the run timer: "45 秒" / "3 分 12 秒" / "1 小时 05 分".
 * Seconds are kept under a minute so "已运行 59 秒" never reads as "1 分".
 */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const seconds = total % 60;
    return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${String(rest).padStart(2, "0")} 分` : `${hours} 小时`;
}
