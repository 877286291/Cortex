import { memo, useEffect, useRef, useState } from 'react';
import { ArrowUp, Square, Plus, ChevronDown, Paperclip, FileText, Users, Wand2, X, Loader2, Zap } from 'lucide-react';
import type { CopilotChatInputProps } from '@copilotkit/react-core/v2';
import { useDismiss } from '@/use-dismiss';
import * as authApi from '@/auth';

export interface InputReporter {
  reportUser: (text: string) => void;
}

/** 输入区对外能力（欢迎页建议卡 → 填充 composer；askUserQuestion → 直接提交答案） */
export interface InputApi {
  fill: (text: string) => void;
  focus: () => void;
  /** 直接以给定文本发送一条消息（用于选择题答案回填）。 */
  submit: (text: string) => void;
}

/*
 * 模型列表：只保留 qwen3.8-27b；「自定义模型」在下拉底部动态添加
 * （名称持久化到 localStorage）。
 * TODO(backend): 当前为展示占位，选中仅更新按钮文案；
 * 真实模型切换需要把所选 model 传给 /copilotkit runtime（Mastra 侧按 model 路由）。
 */
const MODELS: { id: string; name: string }[] = [
  { id: 'qwen', name: 'qwen3.8-27b' },
];

/** 自定义模型（名称列表，持久化） */
const CUSTOM_MODELS_KEY = 'cortex.custom-models';
function loadCustomModels(): string[] {
  try {
    const raw = localStorage.getItem(CUSTOM_MODELS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  } catch {
    return [];
  }
}
function saveCustomModels(list: string[]) {
  try {
    localStorage.setItem(CUSTOM_MODELS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

/*
 * 「+ 更多操作」菜单项（视觉对齐 WorkBuddy 添加上下文菜单）。
 * action: 'file' 通用文件 / 'image' 仅图片 → 打开文件选择器并上传到工作空间；
 * 其余项仍为占位。
 */
const CONTEXT_ITEMS: { icon: React.ReactNode; label: string; hint: string; action?: 'file' | 'image' }[] = [
  { icon: <Paperclip className="w-4 h-4" />, label: '添加文件', hint: '工作空间', action: 'file' },
  { icon: <FileText className="w-4 h-4" />, label: '插入图片', hint: '工作空间', action: 'image' },
  { icon: <Users className="w-4 h-4" />, label: '提及智能体', hint: 'TODO(backend)' },
  { icon: <Wand2 className="w-4 h-4" />, label: '调用技能', hint: 'TODO(backend)' },
];

export const ChatInputArea = memo(function ChatInputArea({
  value,
  onChange,
  onSubmitMessage,
  onStop,
  isRunning,
  reporter,
  className,
  frameClassName,
  onApi,
}: CopilotChatInputProps & {
  reporter?: InputReporter;
  /** 外层宽度框架：欢迎屏默认满宽；会话页传 'max-w-[867px] mx-auto' 与消息列同轴居中 */
  frameClassName?: string;
  /** 注册输入区能力（建议卡填充等） */
  onApi?: (api: InputApi) => void;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [model, setModel] = useState(MODELS[0]);
  const [customModels, setCustomModels] = useState<string[]>(() => loadCustomModels());
  const [addingModel, setAddingModel] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const modelBox = useDismiss(modelOpen, () => setModelOpen(false));
  const ctxBox = useDismiss(ctxOpen, () => setCtxOpen(false));

  /* ── @ 添加上下文：输入 @（前为空白/行首/中文）→ 列出工作区文件 → 选中插入 @路径 ── */
  type AtFile = { name: string; path: string };
  const [atMenu, setAtMenu] = useState<{ query: string; start: number } | null>(null);
  const [atFiles, setAtFiles] = useState<AtFile[]>([]);
  const [atLoaded, setAtLoaded] = useState(false);
  const [atIndex, setAtIndex] = useState(0);
  const atBox = useDismiss(atMenu !== null, () => setAtMenu(null));

  useEffect(() => {
    if (!atMenu || atLoaded) return;
    setAtLoaded(true);
    (async () => {
      try {
        const res = await fetch('/workspace/me/tree');
        const data = (await res.json()) as {
          tree?: { name: string; type: 'dir' | 'file'; children?: unknown[] }[];
        };
        const out: AtFile[] = [];
        const walk = (nodes: { name: string; type: string; children?: unknown[] }[], prefix: string) => {
          for (const n of nodes) {
            const p = prefix ? `${prefix}/${n.name}` : n.name;
            if (n.type === 'dir') walk((n.children ?? []) as typeof nodes, p);
            else out.push({ name: n.name, path: p });
          }
        };
        walk(data.tree ?? [], '');
        setAtFiles(out);
      } catch {
        setAtFiles([]);
      }
    })();
  }, [atMenu, atLoaded]);

  const atFiltered = atMenu
    ? atFiles
        .filter((f) => {
          const q = atMenu.query.toLowerCase();
          if (!q) return true;
          return f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
        })
        .sort((a, b) => a.path.localeCompare(b.path))
        .slice(0, 8)
    : [];

  const selectAtFile = (path: string) => {
    const ta = taRef.current;
    const v = value ?? '';
    const caret = ta?.selectionStart ?? v.length;
    const atIdx = v.slice(0, caret).lastIndexOf('@');
    if (atIdx < 0) {
      setAtMenu(null);
      return;
    }
    const insertion = `@${path} `;
    const next = v.slice(0, atIdx) + insertion + v.slice(caret);
    onChange?.(next);
    setAtMenu(null);
    ta?.focus();
    requestAnimationFrame(() => {
      const pos = atIdx + insertion.length;
      ta?.setSelectionRange(pos, pos);
    });
  };

  /* 注册输入区能力（建议卡填充 / 聚焦 / 直接提交答案） */
  useEffect(() => {
    if (!onApi) return;
    onApi({
      fill: (text) => onChange?.(text),
      focus: () => taRef.current?.focus(),
      submit: (text) => submitWithRef.current(text),
    });
  }, [onApi, onChange]);

  /* 附件（上传到当前用户工作空间 uploads/，发送时把路径写进消息让 agent 可读） */
  type Attachment = { id: string; name: string; status: 'uploading' | 'done' | 'error'; path?: string };
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const openFilePicker = (accept?: string) => {
    setCtxOpen(false);
    const input = fileRef.current;
    if (!input) return;
    input.accept = accept ?? ''; // 立即生效（ref 不触发重渲染，须直接改 DOM）
    input.value = ''; // 允许重选同一文件
    input.click();
  };

  const handleFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    for (const f of files) {
      const id = crypto.randomUUID();
      setAttachments((a) => [...a, { id, name: f.name, status: 'uploading' }]);
      try {
        const { path } = await authApi.uploadFile(f);
        setAttachments((a) => a.map((x) => (x.id === id ? { ...x, status: 'done', path } : x)));
      } catch {
        setAttachments((a) => a.map((x) => (x.id === id ? { ...x, status: 'error' } : x)));
      }
    }
  };

  const removeAttachment = (id: string) =>
    setAttachments((a) => a.filter((x) => x.id !== id));

  // 提交一条消息（composer 内的文本 + 附件）。供 Enter 与外部（如选择题回填）复用。
  const submitWith = (overrideText?: string) => {
    if (isRunning) return;
    const base = (overrideText ?? value ?? '').trim();
    if (attachments.some((a) => a.status === 'uploading')) return; // 等上传完成
    const done = attachments.filter((a) => a.status === 'done');
    if (!base && !done.length) return;
    // 识别消息里 @ 引用的工作区文件（@path，path 到空白/行尾为止）
    const refs = [...base.matchAll(/@([^\s@]+)\b/g)].map((m) => m[1]).filter(Boolean);
    let text = base;
    if (done.length) {
      text = `${base ? base + '\n\n' : ''}附件已上传到工作空间 uploads/ 目录：${done.map((a) => a.path ?? a.name).join('、')}。需要用时可用命令读取该目录下的文件。`;
    }
    if (refs.length) {
      text += `\n\n（用户引用了工作区文件：${refs.join('、')}，请用 exec 读取后再作答。）`;
    }
    reporter?.reportUser(base || `上传了 ${done.length} 个文件`);
    onSubmitMessage?.(text);
    setAttachments([]);
    if (overrideText !== undefined) onChange?.(''); // 外部直接提交后清空 composer
  };
  // 让注册的 submit 永远调用最新闭包（value/attachments 会随渲染变化）
  const submitWithRef = useRef<(t?: string) => void>(() => {});
  submitWithRef.current = submitWith;
  const submit = () => submitWith();

  // @ 触发检测：光标前最后一个 @ 之前是空白/行首/中文 → 打开菜单；否则关闭
  const detectAtMenu = (v: string, caret: number) => {
    const before = v.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0) {
      setAtMenu(null);
      return;
    }
    const prev = at === 0 ? '' : before[at - 1];
    const okPrev = prev === '' || /[\s\u4e00-\u9fff，。！？；：,;:!?()（）"'“”‘’]/.test(prev);
    const after = before.slice(at + 1);
    // @ 之后到光标之间不能含空白（还在输入过滤词）
    if (okPrev && !/\s/.test(after)) {
      setAtMenu((cur) =>
        cur && cur.start === at && cur.query === after ? cur : { query: after, start: at },
      );
      setAtIndex(0);
      setAtLoaded(false);
    } else {
      setAtMenu(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (atMenu && atFiltered.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAtIndex((i) => (i + 1) % atFiltered.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAtIndex((i) => (i - 1 + atFiltered.length) % atFiltered.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const f = atFiltered[atIndex];
        if (f) selectAtFile(f.path);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setAtMenu(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  // 自适应高度
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  }, [value]);

  return (
    <div className={`pointer-events-none pb-6 ${className ?? ''}`}>
      <div className={`pointer-events-auto ${frameClassName ?? 'w-full'}`}>
        <div className="bg-surface border border-line rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.05)] focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 transition-all" ref={atBox}>
          <div className="relative">
          <textarea
            ref={taRef}
            rows={2}
            value={value}
            onChange={(e) => {
              onChange?.(e.target.value);
              detectAtMenu(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            onKeyDown={handleKeyDown}
            placeholder="今天帮你做些什么？@ 添加上下文，/调用技能与指令"
            className="w-full bg-transparent border-0 px-4 pt-4 pb-2 text-[15px] text-ink placeholder:text-ink-faint focus:ring-0 focus:outline-none resize-none leading-relaxed"
          />
          {/* @ 添加上下文菜单：工作区文件，方向键/回车选中 */}
          {atMenu && (
            <div className="absolute left-0 bottom-full mb-1 w-72 max-h-64 overflow-y-auto rounded-xl border border-line-soft bg-surface shadow-[0_8px_24px_-8px_rgba(15,23,42,0.16)] p-1.5 z-40">
              <p className="px-2.5 py-1 text-[11px] font-medium text-ink-faint">
                {atFiles.length ? '工作区文件' : '加载中…'}
              </p>
              {atFiltered.length === 0 && atLoaded && (
                <p className="px-2.5 py-2 text-[12px] text-ink-faint">没有匹配的文件</p>
              )}
              {atFiltered.map((f, i) => (
                <button
                  key={f.path}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault(); // 避免抢 textarea 焦点
                    selectAtFile(f.path);
                  }}
                  onMouseEnter={() => setAtIndex(i)}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-[13px] transition-colors ${
                    i === atIndex ? 'bg-primary-soft text-ink' : 'text-ink hover:bg-surface-2'
                  }`}
                  title={f.path}
                >
                  <FileText className="w-3.5 h-3.5 shrink-0 text-ink-soft" />
                  <span className="truncate">{f.name}</span>
                  <span className="ml-auto text-[10px] font-mono text-ink-faint truncate max-w-[90px]">
                    {f.path}
                  </span>
                </button>
              ))}
            </div>
          )}
          </div>
          {/* 附件 chip（上传中/完成/失败，可删除） */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pb-2">
              {attachments.map((a) => (
                <span
                  key={a.id}
                  className={`inline-flex items-center gap-1.5 pl-2 pr-1 h-7 rounded-full border text-[12px] max-w-[240px] ${
                    a.status === 'error'
                      ? 'border-err/40 bg-err/10 text-err'
                      : 'border-line-soft bg-surface-2 text-ink-soft'
                  }`}
                  title={a.status === 'error' ? '上传失败' : a.path ?? a.name}
                >
                  {a.status === 'uploading' ? (
                    <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  ) : (
                    <Paperclip className="w-3 h-3 shrink-0" />
                  )}
                  <span className="truncate">{a.name}</span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.id)}
                    className="h-5 w-5 rounded-full hover:bg-ink/10 flex items-center justify-center shrink-0"
                    title="移除"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* 隐藏文件选择器（+ 菜单触发） */}
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            style={{ display: 'none' }}
            onChange={handleFiles}
          />
          {/* 底部工具行：左「添加上下文」· 右「快速模式 + 模型 + 发送」（Stitch 设计稿） */}
          <div className="flex items-center px-3 pb-3 pt-1">
            {/* 添加上下文（+ 菜单：上传文件/图片到工作空间） */}
            <div className="relative" ref={ctxBox}>
              <button
                type="button"
                onClick={() => {
                  setCtxOpen((v) => !v);
                  setModelOpen(false);
                }}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  ctxOpen ? 'bg-surface-3 text-ink' : 'text-ink-soft hover:text-ink hover:bg-surface-3'
                }`}
                title="添加上下文"
              >
                <Plus className="w-4 h-4" />
                <span>添加上下文</span>
              </button>
              {ctxOpen && (
                <div className="absolute bottom-10 left-0 w-56 rounded-xl border border-line-soft bg-surface shadow-[0_8px_24px_-8px_rgba(15,23,42,0.12)] p-1.5 z-30">
                  <p className="px-2.5 py-1.5 text-xs text-ink-soft">添加上下文</p>
                  {CONTEXT_ITEMS.map((it) => (
                    <button
                      key={it.label}
                      type="button"
                      onClick={() => {
                        if (it.action) openFilePicker(it.action === 'image' ? 'image/*' : undefined);
                        else setCtxOpen(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-surface-2 text-sm text-ink transition-colors"
                    >
                      <span className="text-ink-soft">{it.icon}</span>
                      <span>{it.label}</span>
                      <span className="ml-auto text-[10px] text-ink-faint font-mono">{it.hint}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="ml-auto flex items-center gap-2">
              {/* 模型选择器（下拉：名称 + 倍率；设计稿「快速模式」= 默认快速） */}
              <div className="relative" ref={modelBox}>
                <button
                  type="button"
                  onClick={() => {
                    setModelOpen((v) => !v);
                    setCtxOpen(false);
                  }}
                  className="h-8 pl-2.5 pr-2 rounded-lg bg-surface-2 text-[13px] font-medium text-ink hover:bg-surface-4 flex items-center gap-1 transition-colors"
                  title="选择模型"
                >
                  <Zap className="w-3.5 h-3.5 text-primary" fill="currentColor" />
                  <span>{model.name}</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-ink-faint transition-transform ${modelOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {modelOpen && (
                  <div className="absolute bottom-10 right-0 w-64 rounded-xl border border-line-soft bg-surface shadow-[0_8px_24px_-8px_rgba(15,23,42,0.12)] p-1.5 z-30">
                    <p className="px-2.5 py-1.5 text-xs text-ink-soft">选择模型</p>
                    {MODELS.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setModel(m);
                          setModelOpen(false);
                          // TODO(backend): 将 m.id 传给 runtime 切换真实模型
                        }}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm transition-colors ${
                          model.name === m.name ? 'bg-surface-3 text-ink font-medium' : 'text-ink hover:bg-surface-2'
                        }`}
                      >
                        <span className="truncate">{m.name}</span>
                      </button>
                    ))}
                    {customModels.map((name) => (
                      <div
                        key={name}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setModel({ id: name, name });
                          setModelOpen(false);
                        }}
                        onKeyDown={(e) => e.key === 'Enter' && setModel({ id: name, name })}
                        className={`w-full flex items-center gap-2.5 pl-2.5 pr-1 py-2 rounded-lg text-sm cursor-pointer transition-colors ${
                          model.name === name ? 'bg-surface-3 text-ink font-medium' : 'text-ink hover:bg-surface-2'
                        }`}
                      >
                        <span className="flex-1 truncate">{name}</span>
                        <button
                          type="button"
                          title="删除自定义模型"
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = customModels.filter((x) => x !== name);
                            setCustomModels(next);
                            saveCustomModels(next);
                            if (model.name === name) setModel(MODELS[0]);
                          }}
                          className="h-6 w-6 shrink-0 rounded-md flex items-center justify-center text-ink-faint hover:text-err hover:bg-err/10 transition-colors"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                    <div className="h-px bg-line-soft my-1" />
                    {addingModel ? (
                      <form
                        className="px-2 pb-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const name = newModelName.trim();
                          if (!name) return;
                          if (customModels.some((x) => x === name) || MODELS.some((m) => m.name === name)) {
                            setNewModelName('');
                            return;
                          }
                          const next = [...customModels, name];
                          setCustomModels(next);
                          saveCustomModels(next);
                          setModel({ id: name, name });
                          setAddingModel(false);
                          setNewModelName('');
                          setModelOpen(false);
                        }}
                      >
                        <input
                          autoFocus
                          value={newModelName}
                          onChange={(e) => setNewModelName(e.target.value)}
                          onKeyDown={(e) => e.key === 'Escape' && setAddingModel(false)}
                          placeholder="输入模型名称，回车添加"
                          className="w-full h-8 px-2.5 rounded-lg bg-surface-2 text-[13px] text-ink placeholder:text-ink-faint outline-none border border-transparent focus:border-primary transition-colors"
                          spellCheck={false}
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setAddingModel(true)}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] text-ink-soft hover:bg-surface-2 hover:text-ink transition-colors"
                      >
                        <Plus className="w-4 h-4" /> 自定义模型
                      </button>
                    )}
                  </div>
                )}
              </div>

              {isRunning ? (
                <button
                  type="button"
                  onClick={() => onStop?.()}
                  className="h-8 w-8 rounded-lg bg-primary text-primary-fg flex items-center justify-center transition-transform active:scale-95"
                  title="停止生成"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!value?.trim() && !attachments.some((a) => a.status === 'done')}
                  className="h-8 w-8 rounded-lg bg-primary text-primary-fg flex items-center justify-center transition-all active:scale-95 disabled:bg-primary/30 disabled:cursor-default"
                  title="发送消息"
                >
                  <ArrowUp className="w-4 h-4 stroke-[2.5]" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
