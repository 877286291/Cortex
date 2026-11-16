import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { execInWorkspace, WorkspaceError, CORTEX_USER_ID_KEY } from '../workspace/workspace';

export function getUserIdFromContext(requestContext: unknown): string | undefined {
  const rc = requestContext as { get?: (k: string) => unknown } | undefined;
  const v = rc?.get?.(CORTEX_USER_ID_KEY);
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * Execute a shell command inside the current user's Docker workspace container.
 *
 * The container is the security boundary: commands run in an isolated
 * per-user environment, with a hard timeout (default 20s, max 60s) and capped,
 * truncated output returned to the model.
 */
export const execTool = createTool({
  id: 'exec',
  title: 'Execute Command',
  description:
    'Run a shell command (bash) inside the user\'s own isolated workspace and return its output. Use it when the user asks to run commands, inspect their workspace/files, check system info, or run scripts. The working directory is the workspace root. Returns exit code, stdout, stderr. Commands are terminated after a timeout (default 20s, max 60s).',
  inputSchema: z.object({
    command: z
      .string()
      .min(1)
      .describe('The shell command to execute, e.g. "ls -la" or "python3 script.py"'),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(60_000)
      .optional()
      .describe('Timeout in milliseconds (default 20000, max 60000)'),
  }),
  outputSchema: z.object({
    command: z.string(),
    exitCode: z.number().nullable().describe('Process exit code; null if killed by timeout'),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    durationMs: z.number(),
  }),
  execute: async ({ command, timeoutMs }, { requestContext }) => {
    const userId = getUserIdFromContext(requestContext);
    if (!userId) {
      throw new WorkspaceError('no user identified for this request');
    }
    return execInWorkspace(userId, { command, timeoutMs });
  },
});
