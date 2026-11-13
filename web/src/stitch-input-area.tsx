import { memo, useEffect, useRef } from 'react';
import { Paperclip, Zap, ArrowRight, Square } from 'lucide-react';
import type { CopilotChatInputProps } from '@copilotkit/react-core/v2';

export interface InputReporter {
  reportUser: (text: string) => void;
}

/**
 * Stitch 设计的输入区：扁平内嵌于视口底部。
 * 接收 CopilotChat 的 input slot props（value / onChange / onSubmitMessage / isRunning），
 * 保留真实发送/停止能力。
 */
export const StitchInputArea = memo(function StitchInputArea({
  value,
  onChange,
  onSubmitMessage,
  onStop,
  isRunning,
  reporter,
  className,
}: CopilotChatInputProps & { reporter?: InputReporter }) {
  const taRef = useRef<HTMLTextAreaElement>(null);

  // 提交时把用户消息上报给左栏"最近会话"
  const submit = () => {
    const text = (value ?? '').trim();
    if (!text || isRunning) return;
    reporter?.reportUser(text);
    onSubmitMessage?.(text);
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
    <div className={`p-4 bg-white/90 backdrop-blur-md border-t border-slate-200/60 shrink-0 ${className ?? ''}`}>
      <div className="max-w-3xl mx-auto">
        <div className="relative bg-slate-50/70 hover:bg-slate-50 focus-within:bg-white border border-slate-200 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/15 rounded-2xl p-3 shadow-xs hover:shadow-sm transition-all">
          <textarea
            ref={taRef}
            rows={2}
            value={value}
            onChange={(e) => onChange?.(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="向智能体提问，或让它执行查询 / 分析 / 计算…"
            className="w-full bg-transparent border-0 p-1 text-xs text-slate-800 placeholder-slate-400 focus:ring-0 focus:outline-none resize-none leading-relaxed"
          />
          <div className="flex items-center justify-between pt-2 mt-1 border-t border-slate-200/60">
            <div className="flex items-center gap-1.5">
              <button type="button" className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-lg transition-colors" title="上传附件或参考文档">
                <Paperclip className="w-4 h-4" />
              </button>
              <button type="button" className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-lg transition-colors" title="快捷指令">
                <Zap className="w-4 h-4" />
              </button>
              <div className="h-3 w-px bg-slate-200 mx-0.5" />
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-white border border-slate-200/80 text-[10px] text-slate-600 font-medium shadow-2xs">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                <span>qwen3.8-27b · 局域网</span>
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <span className="text-[11px] text-slate-400 hidden sm:inline-block">Enter 发送 · Shift + Enter 换行</span>
              {isRunning ? (
                <button
                  type="button"
                  onClick={() => onStop?.()}
                  className="h-8 w-8 rounded-xl bg-slate-700 hover:bg-slate-800 text-white flex items-center justify-center shadow-sm transition-all active:scale-95"
                  title="停止生成"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!value?.trim()}
                  className="h-8 w-8 rounded-xl bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-500 hover:to-blue-600 disabled:opacity-40 disabled:hover:from-blue-600 disabled:hover:to-blue-700 text-white flex items-center justify-center shadow-sm shadow-blue-500/25 transition-all active:scale-95 ring-1 ring-blue-500/30"
                  title="发送消息"
                >
                  <ArrowRight className="w-4 h-4 stroke-[2.5]" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
