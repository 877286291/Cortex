import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * A self-contained "web search" tool.
 *
 * To keep the demo fully offline and deterministic, it searches a small
 * curated knowledge base instead of hitting a real search API. Swap the
 * body of `execute` for a real provider (e.g. Tavily, Serper, or a
 * DuckDuckGo endpoint) to make it live — the tool contract stays the same.
 */

type Entry = {
  title: string;
  url: string;
  keywords: string[];
  snippet: string;
};

const KNOWLEDGE_BASE: Entry[] = [
  {
    title: 'What is Ollama?',
    url: 'https://ollama.com',
    keywords: ['ollama', 'local', 'llm', 'model', 'run', 'offline'],
    snippet:
      'Ollama is an open-source tool for running large language models locally on your own machine, with no API key or external network required.',
  },
  {
    title: 'What is Mastra?',
    url: 'https://mastra.ai',
    keywords: ['mastra', 'agent', 'typescript', 'framework', 'workflow', 'ai'],
    snippet:
      'Mastra is a TypeScript framework for building production AI agents, workflows, and tool-calling systems with first-class observability and memory.',
  },
  {
    title: 'What is CopilotKit?',
    url: 'https://copilotkit.ai',
    keywords: ['copilotkit', 'copilot', 'ui', 'react', 'agentic', 'frontend', 'ag-ui'],
    snippet:
      'CopilotKit provides React components and hooks for building agentic user interfaces. It talks to backend agents over the open AG-UI protocol.',
  },
  {
    title: 'What is the AG-UI protocol?',
    url: 'https://github.com/ag-ui-protocol',
    keywords: ['ag-ui', 'protocol', 'agent', 'frontend', 'event', 'stream', 'copilotkit'],
    snippet:
      'AG-UI is an open protocol that standardizes how frontend UIs and AI agents exchange events (messages, tool calls, state) over a stream.',
  },
  {
    title: 'What are function / tool calling?',
    url: 'https://platform.openai.com/docs/guides/function-calling',
    keywords: ['tool', 'calling', 'function', 'agent', 'zod', 'schema', 'rag'],
    snippet:
      'Tool calling lets an LLM invoke typed functions (defined with schemas) to fetch data or act on the world, then reason over the results.',
  },
];

function normalize(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim();
}

function score(query: string, entry: Entry): number {
  const q = normalize(query);
  const qTokens = q.split(/\s+/).filter(Boolean);
  let total = 0;
  const haystack = normalize(`${entry.title} ${entry.snippet} ${entry.keywords.join(' ')}`);
  for (const tok of qTokens) {
    if (haystack.includes(tok)) total += 2;
    // partial token match
    else if (tok.length > 3 && haystack.split(' ').some((h) => h.startsWith(tok.slice(0, 4)))) {
      total += 1;
    }
  }
  return total;
}

export const webSearchTool = createTool({
  id: 'webSearch',
  title: 'Web Search',
  description:
    'Search a curated knowledge base for relevant facts. Use it to look up definitions or background on a topic. Returns up to 3 results, each with a title, url, and snippet.',
  inputSchema: z.object({
    query: z.string().min(1).describe('The search query'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe('Maximum number of results to return (default 3)'),
  }),
  outputSchema: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      relevance: z.number(),
    }),
  ),
  execute: async ({ query, maxResults = 3 }) => {
    const ranked = KNOWLEDGE_BASE.map((e) => ({ entry: e, score: score(query, e) }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults);

    if (ranked.length === 0) {
      return [];
    }

    return ranked.map(({ entry, score }) => ({
      title: entry.title,
      url: entry.url,
      snippet: entry.snippet,
      relevance: score,
    }));
  },
});
