"use client";

import {Card} from "@heroui/react";
import {PromptSuggestion} from "@heroui-pro/react";
import {useRouter} from "next/navigation";

import {EXPLORE_CATEGORIES} from "../data/chat";

export function ExplorePage() {
  const router = useRouter();

  const startPrompt = (prompt: string) => {
    router.push(`/new?prompt=${encodeURIComponent(prompt)}`);
  };

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[960px] flex-col px-4 py-8">
        <PromptSuggestion variant="card">
          <PromptSuggestion.Header>
            <PromptSuggestion.Title>日常工作入门提示</PromptSuggestion.Title>
            <PromptSuggestion.Description>
              选一个开始真实对话。提示词会作为首条消息发送给 Cortex。
            </PromptSuggestion.Description>
          </PromptSuggestion.Header>

          <div className="mt-8 flex flex-col gap-8">
            {EXPLORE_CATEGORIES.map((category) => (
              <PromptSuggestion.Group
                key={category.id}
                description={category.subtitle}
                label={category.title}
              >
                <PromptSuggestion.Items>
                  {category.prompts.map((prompt) => (
                    <PromptSuggestion.Item key={prompt.id} onPress={() => startPrompt(prompt.title)}>
                      <Card.Header>
                        <PromptSuggestion.ItemTitle>{prompt.title}</PromptSuggestion.ItemTitle>
                        <PromptSuggestion.ItemDescription>
                          {prompt.description}
                        </PromptSuggestion.ItemDescription>
                      </Card.Header>
                    </PromptSuggestion.Item>
                  ))}
                </PromptSuggestion.Items>
              </PromptSuggestion.Group>
            ))}
          </div>
        </PromptSuggestion>
      </div>
    </div>
  );
}
