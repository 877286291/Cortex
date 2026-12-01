import type {ReactNode} from "react";

import {cookies} from "next/headers";

import {AuthGate} from "../../components/auth-gate";
import {ChatShell} from "../../components/chat-shell";

/**
 * The workspace (aside) panel is collapsed by default. AppLayout persists the
 * user's explicit toggle to the `aside_state` cookie (max-age one year), so
 * read it here to restore that choice across reloads; without it, fall back
 * to the collapsed default.
 */
export default async function AppLayoutGroup({children}: {children: ReactNode}) {
  const cookieStore = await cookies();
  const defaultAsideOpen = cookieStore.get("aside_state")?.value === "true";

  return (
    <AuthGate>
      <ChatShell defaultAsideOpen={defaultAsideOpen}>{children}</ChatShell>
    </AuthGate>
  );
}
