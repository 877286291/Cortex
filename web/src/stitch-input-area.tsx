import { memo, useEffect, useRef, useState } from 'react';
import { ArrowUp, Square, Plus, ChevronDown, Paperclip, FileText, Users, Wand2, X, Loader2 } from 'lucide-react';
import type { CopilotChatInputProps } from '@copilotkit/react-core/v2';
import { useDismiss } from '@/use-dismiss';
import * as authApi from '@/auth';

export interface InputReporter {
  reportUser: (text: string) => void;
}

/*
 * 模型列表（视觉对齐 WorkBuddy：名称 + 倍率）。
 * TODO(backend): 当前为展示占位，选中仅更新按钮文案；
 * 真实模型切换需要把所选 model 传给 /copilotkit runtime（Mastra 侧按 model 路由到 192.168.0.6:8000 的不同 model）。
 */
const MODELS: { id: string; name: string; rate: string }[] = [
  { id: 'quick', name: '快速', rate: '0.21x' },
  { id: 'balanced', name: '均衡', rate: '0.65x' },
  { id: 'ultimate', name: '极致', rate: '1.20x' },
  { id: 'qwen', name: 'qwen3.8-27b', rate: '1.00x' },
];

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

export const StitchInputArea = memo(function StitchInputArea({
  value,
  onChange,
  onSubmitMessage,
  onStop,
  isRunning,
  reporter,
  className,
  frameClassName,
}: CopilotChatInputProps & {
  reporter?: InputReporter;
  /** 外层宽度框架：欢迎屏默认满宽；会话页传 'max-w-[867px] mx-auto' 与消息列同轴居中 */
  frameClassName?: string;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [model, setModel] = useState(MODELS[0]);
  const modelBox = useDismiss(modelOpen, () => setModelOpen(false));
  const ctxBox = useDismiss(ctxOpen, () => setCtxOpen(false));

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

  // 提交时把用户消息上报给左栏"最近会话"
  const submit = () => {
    if (isRunning) return;
    const base = (value ?? '').trim();
    if (attachments.some((a) => a.status === 'uploading')) return; // 等上传完成
    const done = attachments.filter((a) => a.status === 'done');
    if (!base && !done.length) return;
    const text = done.length
      ? `${base ? base + '\n\n' : ''}附件已上传到工作空间 uploads/ 目录：${done.map((a) => a.path ?? a.name).join('、')}。需要用时可用命令读取该目录下的文件。`
      : base;
    reporter?.reportUser(base || `上传了 ${done.length} 个文件`);
    onSubmitMessage?.(text);
    setAttachments([]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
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
    <div className={`pointer-events-none ${className ?? ''}`}>
      <div className={`pointer-events-auto ${frameClassName ?? 'w-full'}`}>
        <div className="bg-white border border-[#e6e6e6] rounded-[24px] shadow-[0_16px_32px_-8px_rgba(0,0,0,0.03),0_2px_4px_-4px_rgba(0,0,0,0.06)] focus-within:border-[#d9d9d9] focus-within:shadow-[0_16px_40px_-8px_rgba(0,0,0,0.06),0_2px_4px_-4px_rgba(0,0,0,0.08)] transition-all">
          <textarea
            ref={taRef}
            rows={2}
            value={value}
            onChange={(e) => onChange?.(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="今天帮你做些什么？@ 添加上下文，/调用技能与指令"
            className="w-full bg-transparent border-0 px-4 pt-4 pb-2 text-[15px] text-black/90 placeholder-black/40 focus:ring-0 focus:outline-none resize-none leading-relaxed"
          />
          {/* 附件 chip（上传中/完成/失败，可删除） */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pb-2">
              {attachments.map((a) => (
                <span
                  key={a.id}
                  className={`inline-flex items-center gap-1.5 pl-2 pr-1 h-7 rounded-full border text-[12px] max-w-[240px] ${
                    a.status === 'error'
                      ? 'border-[#f6b6b6] bg-[#fdf3f3] text-[#c03030]'
                      : 'border-[#e6e6e6] bg-[#f7f7f7] text-black/70'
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
                    className="h-5 w-5 rounded-full hover:bg-black/10 flex items-center justify-center shrink-0"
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
          {/* 底部工具行：左「更多操作」· 右「模型 + 发送」 */}
          <div className="flex items-center px-3 pb-3 pt-1">
            {/* 更多操作（+ 添加上下文菜单） */}
            <div className="relative" ref={ctxBox}>
              <button
                type="button"
                onClick={() => {
                  setCtxOpen((v) => !v);
                  setModelOpen(false);
                }}
                className={`h-8 w-8 rounded-full flex items-center justify-center transition-colors ${
                  ctxOpen ? 'bg-[#f2f2f2] text-black' : 'text-black/60 hover:bg-[#f2f2f2]'
                }`}
                title="添加上下文"
              >
                <Plus className="w-[18px] h-[18px]" />
              </button>
              {ctxOpen && (
                <div className="absolute bottom-10 left-0 w-56 rounded-xl border border-[#e6e6e6] bg-white shadow-[0_8px_24px_-8px_rgba(0,0,0,0.12)] p-1.5 z-30">
                  <p className="px-2.5 py-1.5 text-xs text-black/40">添加上下文</p>
                  {CONTEXT_ITEMS.map((it) => (
                    <button
                      key={it.label}
                      type="button"
                      onClick={() => {
                        if (it.action) openFilePicker(it.action === 'image' ? 'image/*' : undefined);
                        else setCtxOpen(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#f7f7f7] text-sm text-black/90 transition-colors"
                    >
                      <span className="text-black/50">{it.icon}</span>
                      <span>{it.label}</span>
                      <span className="ml-auto text-[10px] text-black/30 font-mono">{it.hint}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="ml-auto flex items-center gap-2">
              {/* 模型选择器（下拉，对齐 WorkBuddy：名称 + 倍率） */}
              <div className="relative" ref={modelBox}>
                <button
                  type="button"
                  onClick={() => {
                    setModelOpen((v) => !v);
                    setCtxOpen(false);
                  }}
                  className="h-8 px-2.5 rounded-full text-sm text-black/90 flex items-center gap-1 hover:bg-[#f2f2f2] transition-colors"
                  title="选择模型"
                >
                  <span>{model.name}</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-black/40 transition-transform ${modelOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {modelOpen && (
                  <div className="absolute bottom-10 right-0 w-60 max-h-80 overflow-y-auto rounded-xl border border-[#e6e6e6] bg-white shadow-[0_8px_24px_-8px_rgba(0,0,0,0.12)] p-1.5 z-30">
                    <p className="px-2.5 py-1.5 text-xs text-black/40">选择模型</p>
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
                          m.id === model.id ? 'bg-[#f2f2f2] text-black font-medium' : 'text-black/90 hover:bg-[#f7f7f7]'
                        }`}
                      >
                        <span className="truncate">{m.name}</span>
                        <span className="ml-auto font-mono text-[11px] text-black/40 shrink-0">{m.rate}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {isRunning ? (
                <button
                  type="button"
                  onClick={() => onStop?.()}
                  className="h-8 w-8 rounded-full bg-black text-white flex items-center justify-center transition-transform active:scale-95"
                  title="停止生成"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!value?.trim() && !attachments.some((a) => a.status === 'done')}
                  className="h-8 w-8 rounded-full bg-black text-white flex items-center justify-center transition-all active:scale-95 disabled:bg-black/20 disabled:cursor-default"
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
