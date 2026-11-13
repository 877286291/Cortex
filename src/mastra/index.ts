import { Mastra } from '@mastra/core/mastra';
import { registerCopilotKit } from '@ag-ui/mastra/copilotkit';
import { coordinatorAgent } from '../agents/coordinator';
import { plannerAgent } from '../agents/planner';
import { analystAgent } from '../agents/analyst';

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
        // Resource id used to scope per-conversation memory.
        resourceId: 'cortex-demo-user',
      }),
    ],
  },
});
