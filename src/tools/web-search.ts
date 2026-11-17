import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Web search — live results from 360 Search (primary) / Sogou (backup), with a
 * small offline knowledge base as the final fallback.
 *
 * This deployment's egress is a datacenter IP: Google/Bing/DuckDuckGo return
 * bot-degraded or captcha pages, so the live backends are the Chinese engines
 * that answer cleanly from here. The tool contract (title/url/snippet) is
 * backend-agnostic.
 *
 * Set CORTEX_WEB_SEARCH=offline to force the offline KB (debug / no egress).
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
    keywords: ['copilotkit', 'ui', 'react', 'agentic', 'frontend', 'ag-ui'],
    snippet:
      'CopilotKit provides React components and hooks for building agentic user interfaces. It talks to backend agents over the open AG-UI protocol.',
  },
  {
    title: 'What is the AG-UI protocol?',
    url: 'https://github.com/ag-ui-protocol',
    keywords: ['ag-ui', 'protocol', 'agent', 'frontend', 'event', 'stream', 'copilotkit'],
    snippet:
      'AG-UI is an open protocol that standardizing how frontend UIs and AI agents exchange events (messages, tool calls, state) over a stream.',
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
    else if (tok.length > 3 && haystack.split(' ').some((h) => h.startsWith(tok.slice(0, 4)))) {
      total += 1;
    }
  }
  return total;
}

/* -- Live search ---------------------------------------------------------- */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

type LiveResult = { title: string; url: string; snippet: string };

/** Fetch + parse a search engine. Returns [] when nothing parseable. */
async function fetchEngine(
  buildUrl: (q: string) => string,
  parse: (html: string) => LiveResult[],
  query: string,
  limit: number,
): Promise<LiveResult[]> {
  const res = await fetch(buildUrl(query), {
    headers: { 'user-agent': UA, accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`http ${res.status}`);
  const html = await res.text();
  return parse(html).slice(0, limit);
}

/** 360 Search: title/url in <h3><a> blocks, snippet in the following
 * `<span data-result-summary>` (inside `<p class="res-desc">`). */
function parse360(html: string): LiveResult[] {
  const out: LiveResult[] = [];
  for (const m of html.matchAll(/<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = stripTags(m[2]);
    const url = decodeEntities(m[1]);
    if (!title || !url || url.startsWith('javascript')) continue;
    // Snippet lives a little after the </a>, within the same result block.
    const tail = html.slice(m.index + m[0].length, m.index + m[0].length + 1200);
    const sm = tail.match(/data-result-summary[^>]*>([\s\S]*?)<\/span>/);
    const snippet = sm ? stripTags(sm[1]) : '';
    out.push({ title, url, snippet });
  }
  return out;
}

/** Sogou: same <h3><a> shape; snippet in following <p class="...text"> if present. */
function parseSogou(html: string): LiveResult[] {
  const out: LiveResult[] = [];
  for (const m of html.matchAll(/<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = stripTags(m[2]);
    const url = decodeEntities(m[1]);
    if (title && url && !url.startsWith('javascript')) {
      const sm = m[0].match(/<p[^>]*>([\s\S]*?)<\/p>/);
      out.push({ title, url, snippet: sm ? stripTags(sm[1]) : '' });
    }
  }
  return out;
}

/** Try the live engines in order; return the first non-empty result set. */
async function liveSearch(query: string, limit: number): Promise<LiveResult[]> {
  const engines: (() => Promise<LiveResult[]>)[] = [
    () => fetchEngine((q) => `https://www.so.com/s?q=${encodeURIComponent(q)}`, parse360, query, limit),
    () => fetchEngine((q) => `https://www.sogou.com/web?query=${encodeURIComponent(q)}`, parseSogou, query, limit),
  ];
  let lastErr: unknown;
  for (const run of engines) {
    try {
      const r = await run();
      if (r.length > 0) return r;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('no live engine returned results');
}

/* -- Tool ------------------------------------------------------------------- */

function offlineSearch(query: string, maxResults: number) {
  return KNOWLEDGE_BASE.map((e) => ({ entry: e, score: score(query, e) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(({ entry, score: s }) => ({ title: entry.title, url: entry.url, snippet: entry.snippet, relevance: s }));
}

/* -- Core (reused by webSearch tool + domain_search) -------------------- */

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  source: 'web' | 'offline';
}

/** Live-then-offline search, returning clean hits. Shared with domain_search. */
export async function searchWeb(query: string, maxResults = 3): Promise<WebSearchHit[]> {
  if (process.env.CORTEX_WEB_SEARCH !== 'offline') {
    try {
      const live = await liveSearch(query, maxResults);
      return live.map((r) => ({ ...r, source: 'web' as const }));
    } catch (e) {
      console.warn('[webSearch] live search failed, falling back to offline KB:', e instanceof Error ? e.message : e);
    }
  }
  return offlineSearch(query, maxResults).map((r) => ({ ...r, source: 'offline' as const }));
}

export const webSearchTool = createTool({
  id: 'webSearch',
  title: 'Web Search',
  description:
    'Search the live web for current information: news, weather, prices, definitions, recent events. Returns up to N results with title and url (snippet when available). If results are empty or irrelevant, rephrase the query or answer from knowledge and say so.',
  inputSchema: z.object({
    query: z.string().min(1).describe('The search query'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe('Maximum number of results to return (default 3, max 8)'),
  }),
  outputSchema: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      source: z.enum(['web', 'offline']),
    }),
  ),
  execute: async ({ query, maxResults = 3 }) => {
    return searchWeb(query, maxResults);
  },
});
