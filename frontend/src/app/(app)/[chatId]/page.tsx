import {Skeleton} from "@heroui/react/skeleton";
import {Suspense} from "react";

import {ChatPage} from "../../../views/chat-page";

export default function Page({params}: {params: Promise<{chatId: string}>}) {
  return (
    <Suspense fallback={<ChatPageFallback />}>
      <ChatRoute params={params} />
    </Suspense>
  );
}

// Thread ids are client-generated; any id is valid and its history is replayed
// from the backend (agent/connect) by the ChatPage itself.
async function ChatRoute({params}: {params: Promise<{chatId: string}>}) {
  const {chatId} = await params;
  return <ChatPage threadId={chatId} />;
}

function ChatPageFallback() {
  return (
    <div
      aria-busy="true"
      className="flex h-[calc(100svh-var(--chat-navbar-height,64px))] flex-col overflow-hidden"
    >
      <span className="sr-only">正在加载会话</span>
      <div className="mx-auto flex w-full max-w-[calc(25%_+_535.5px)] flex-1 flex-col gap-8 px-4 pt-10">
        <div className="flex justify-end">
          <Skeleton className="h-14 w-2/3 rounded-2xl" />
        </div>
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-5/6 rounded-md" />
          <Skeleton className="h-4 w-3/5 rounded-md" />
        </div>
      </div>
      <div className="bg-background shrink-0 px-4 pb-4 pt-3">
        <Skeleton className="mx-auto h-16 w-full max-w-[calc(25%_+_535.5px)] rounded-2xl" />
      </div>
    </div>
  );
}
