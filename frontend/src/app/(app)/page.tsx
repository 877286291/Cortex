"use client";

import {useRouter} from "next/navigation";
import {useEffect} from "react";

import {useCortex} from "../../lib/cortex-context";

/** Lands on the most recent thread, or the new-chat page when there are none. */
export default function Page() {
  const router = useRouter();
  const {threads, authReady} = useCortex();

  useEffect(() => {
    if (!authReady) return;
    router.replace(threads.length ? `/${threads[0].id}` : "/new");
  }, [authReady, threads, router]);

  return null;
}
