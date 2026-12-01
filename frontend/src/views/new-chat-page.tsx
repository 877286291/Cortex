"use client";

import {PromptSuggestion} from "@heroui-pro/react";
import {useRouter, useSearchParams} from "next/navigation";
import {Suspense, useEffect, useState} from "react";

import {ChatComposer} from "../components/chat-composer";
import {SUGGESTED_PROMPTS} from "../data/chat";
import {useCortex} from "../lib/cortex-context";
import {setPendingChat} from "../lib/pending-chat";
import {newThreadId} from "../lib/threads";
import {workspaceApi, type Suggestion} from "../lib/api";

/** Shown until the personalized list arrives (and as the offline fallback). */
const FALLBACK_SUGGESTIONS: Suggestion[] = SUGGESTED_PROMPTS.map((text, i) => ({
  id: `generic-${i}`,
  kind: "generic",
  text,
}));

/** Small tag above a prompt explaining where the suggestion came from. */
const KIND_LABELS: Record<Suggestion["kind"], string | null> = {
  habit: "按当前时段",
  generic: null,
  recent: "最近聊过",
  workspace: "工作区文件",
};

function NewChatInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {touchThread} = useCortex();
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>(FALLBACK_SUGGESTIONS);

  // Personalized starters from the backend (recent conversations, workspace
  // files, time-of-day habit). Any failure keeps the static grid.
  useEffect(() => {
    let alive = true;
    workspaceApi
      .suggestions()
      .then((list) => {
        if (alive && list.length) setSuggestions(list);
      })
      .catch(() => {
        /* keep fallback */
      });
    return () => {
      alive = false;
    };
  }, []);

  // Shared / library / explore links land here with ?prompt=...
  const urlPrompt = searchParams.get("prompt");
  // A suggestion picked by the user wins over the URL prompt.
  const prefill = suggestion ?? urlPrompt;

  const fillSuggestion = (text: string) => {
    setSuggestion(text);
  };

  const handleSubmit = (text: string, files: File[]) => {
    const id = newThreadId();
    const title = text.trim().replace(/\s+/g, " ").slice(0, 30) || "新对话";
    // The first turn rides along with the navigation; the thread page sends it.
    setPendingChat(id, {text, files});
    touchThread(id, title, title);
    router.push(`/${id}`);
  };

  return (
    <div className="flex h-[calc(100svh-var(--chat-navbar-height,56px))] flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto flex min-h-full w-full max-w-[calc(25%_+_535.5px)] flex-col justify-center px-4 py-10">
          <PromptSuggestion>
            <PromptSuggestion.Header>
              <PromptSuggestion.Title>你想做什么？</PromptSuggestion.Title>
              <PromptSuggestion.Description>
                提出问题，或从下面的建议开始——建议会结合你的历史会话和工作区动态生成。Cortex
                会在你的隔离工作区里执行命令、读写文件、联网搜索。
              </PromptSuggestion.Description>
            </PromptSuggestion.Header>
            <PromptSuggestion.Items>
              {suggestions.map((s) => (
                <PromptSuggestion.Item key={s.id} onPress={() => fillSuggestion(s.text)}>
                  <span className="flex min-w-0 flex-col items-start gap-1">
                    {KIND_LABELS[s.kind] ? (
                      <span className="text-muted text-[11px] leading-none font-medium tracking-wider">
                        {KIND_LABELS[s.kind]}
                      </span>
                    ) : null}
                    <span className="min-w-0 text-wrap-pretty">{s.text}</span>
                  </span>
                </PromptSuggestion.Item>
              ))}
            </PromptSuggestion.Items>
          </PromptSuggestion>
        </div>
      </div>

      <div className="bg-background shrink-0 px-4 pb-4 pt-3">
        <div className="mx-auto w-full max-w-[calc(25%_+_535.5px)]">
          <ChatComposer
            className="w-full"
            prefill={prefill}
            status="ready"
            onSubmit={handleSubmit}
            onStop={() => undefined}
          />
        </div>
      </div>
    </div>
  );
}

export function NewChatPage() {
  // useSearchParams needs a Suspense boundary during prerendering.
  return (
    <Suspense
      fallback={
        <div className="text-muted flex h-[calc(100svh-var(--chat-navbar-height,56px))] items-center justify-center text-sm">
          正在加载…
        </div>
      }
    >
      <NewChatInner />
    </Suspense>
  );
}
