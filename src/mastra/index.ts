import { Mastra } from '@mastra/core/mastra';
import { registerCopilotKit } from '@ag-ui/mastra/copilotkit';
import { coordinatorAgent } from '../agents/coordinator';
import { plannerAgent } from '../agents/planner';
import { analystAgent } from '../agents/analyst';
import { workspaceRoutes } from '../workspace';
import { setAuthContext } from '../auth/users';
import { authRoutes } from '../auth/routes';

/**
 * Cortex — a small multi-agent platform.
 *
 * Three Mastra agents are wired together and exposed to a CopilotKit
 * frontend over the AG-UI protocol through the `/copilotkit` route.
 *
 *   - coordinator: default entry point; delegates to specialist agents
 *   - planner:     breaks goals into concrete, ordered steps
 *   - analyst:     runs tools (search / fetch / compute) and answers
 */
export const mastra = new Mastra({
  agents: { coordinatorAgent, plannerAgent, analystAgent },
  server: {
    port: 4111,
    // Bind to all interfaces so the server is reachable from the LAN.
    host: process.env.MASTRA_HOST ?? '0.0.0.0',
    cors: {
      origin: '*',
      allowMethods: ['*'],
      allowHeaders: ['*'],
    },
    apiRoutes: [
      registerCopilotKit({
        path: '/copilotkit',
        // Resource id used to scope per-conversation memory (per-user override
        // happens in setContext via MASTRA_RESOURCE_ID_KEY).
        resourceId: 'cortex-demo-user',
        // Resolve the acting user (session cookie → x-user-id → demo) and stamp
        // id + name + per-user memory resource into the request context, so the
        // exec tool and memory act on the right user.
        setContext: setAuthContext,
      }),
      ...authRoutes,
      ...workspaceRoutes,
    ],
  },
});
