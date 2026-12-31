"use client";

import {ArrowUpRight, Compass, Comment, Folder, Clock} from "@gravity-ui/icons";
import {Button, Popover} from "@heroui/react";
import {useRouter, useSearchParams} from "next/navigation";
import {Suspense, useEffect, useState} from "react";

import type {TaskOptions} from "../lib/tasks";
import {ChatComposer} from "../components/chat-composer";
import {ParticleWave} from "../components/particle-wave";
import {chatStrings} from "../i18n/strings";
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

/** Label above a prompt explaining where the suggestion came from. */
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
  const [suggestion, setSuggestion] = useState<{text: string; seq: number} | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>(FALLBACK_SUGGESTIONS);

  // Personalized starters from the backend (recent conversations, workspace
  // files, time-of-day habit). Any failure keeps the fallback list.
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
  const prefill = suggestion?.text ?? urlPrompt;

  const fillSuggestion = (text: string) => {
    setIsOpen(false);
    setSuggestion((previous) => ({text, seq: (previous?.seq ?? 0) + 1}));
  };

  const handleSubmit = (text: string, files: File[], options?: TaskOptions) => {
    const id = newThreadId();
    const title = text.trim().replace(/\s+/g, " ").slice(0, 30) || "新对话";
    // The first turn rides along with the navigation; the thread page sends it.
    setPendingChat(id, {text, files, options});
    touchThread(id, title, title);
    router.push(`/${id}`);
  };

  const starters = (
    <Popover isOpen={isOpen} onOpenChange={setIsOpen}>
      <Button variant="ghost" className="cortex-shortcut">
        <Compass aria-hidden className="size-4" />推荐任务
      </Button>
      <Popover.Content placement="bottom" offset={8}>
        <Popover.Dialog aria-label="推荐任务" className="max-h-[min(42svh,360px)] w-96 max-w-[90vw] overflow-y-auto p-2">
          {suggestions.map((s) => {
            const Icon = {habit: Clock, workspace: Folder, recent: Comment, generic: ArrowUpRight}[s.kind];
            return (
              <button
                key={s.id}
                type="button"
                className="hover:bg-default focus-visible:outline-focus flex w-full cursor-pointer items-start gap-3 rounded-xl p-3 text-left text-[14px] leading-6"
                onClick={() => fillSuggestion(s.text)}
              >
                <Icon aria-hidden className="text-muted mt-1 size-4 shrink-0" />
                <span className="min-w-0 wrap-anywhere">
                  {KIND_LABELS[s.kind] && (
                    <span className="text-muted mb-1 block text-xs">{KIND_LABELS[s.kind]}</span>
                  )}
                  {s.text}
                </span>
              </button>
            );
          })}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain px-4">
      <div className="mx-auto flex w-full max-w-[720px] flex-1 flex-col justify-center py-6 [@media(min-height:660px)]:pb-28">
        <ParticleWave />
        <h1 className="cortex-display mb-8 text-center text-[26px] @lg:mb-9 @lg:text-[32px]">
          今天想完成什么？
        </h1>
        <ChatComposer
          className="w-full"
          placeholder="描述任务，或拖入文件"
          prefill={prefill}
          prefillSeq={suggestion?.seq}
          starters={starters}
          status="ready"
          onSubmit={handleSubmit}
          onStop={() => undefined}
        />
      </div>
      <p className="text-muted pb-3 text-center text-xs">{chatStrings.disclaimer}</p>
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
