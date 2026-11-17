import { CORTEX_USER_ID_KEY } from '../workspace/workspace';

/**
 * Resolve the acting user's id from the request context (set by the CopilotKit
 * route's setContext hook). Shared by every user-scoped tool. Returns undefined
 * when no user is identified — callers must reject the operation in that case.
 */
export function userIdFromContext(requestContext: unknown): string | undefined {
  const rc = requestContext as { get?: (k: string) => unknown } | undefined;
  const v = rc?.get?.(CORTEX_USER_ID_KEY);
  return typeof v === 'string' && v ? v : undefined;
}
