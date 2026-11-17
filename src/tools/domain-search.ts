import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { searchWeb } from './web-search';
import { fetchWebTool } from './web-fetch';

type FetchFn = (input: { url: string; maxChars?: number }, ctx: unknown) => Promise<{
  url: string;
  ok: boolean;
  content: string;
  note?: string;
}>;
// fetchWebTool.execute is always defined at runtime; the Mastra Tool type marks
// it optional, so narrow it here for reuse.
const fetchWeb = fetchWebTool.execute as unknown as FetchFn;

/**
 * Systematic, multi-source external research — the "dig deeper than a single
 * webSearch" tool.
 *
 * webSearch returns one query's engine *snippets*; fetchWeb reads one URL. This
 * tool does the legwork of a *research pass*: it runs several query angles,
 * gathers results from multiple (distinct) sources, fetches each top page, and
 * extracts the evidence-relevant text with its source URL. The result is a
 * structured, cited evidence base the coordinator can synthesize an answer from
 * — not a single snippet.
 *
 * It is deterministic (no inner LLM): gathering, dedup-by-domain, and evidence
 * extraction are all mechanical. Synthesis (writing the answer with citations)
 * is left to the model, which is where the judgment belongs.
 */

interface Source {
  title: string;
  url: string;
  snippet: string;
  domain: string;
  /** evidence extracted from the fetched page ('' when fetch failed/blocked) */
  evidence: string;
  fetched: boolean;
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Token set used to score how relevant a passage is to the topic. */
function topicTokens(topic: string, subQueries: string[]): string[] {
  const raw = `${topic} ${subQueries.join(' ')}`.toLowerCase();
  const toks = raw
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of toks) {
    if (!seen.has(t) && out.length < 24) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/** Pick the most topic-relevant lines out of a fetched page body. */
function extractEvidence(text: string, tokens: string[], maxLines = 12): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= 8);
  if (!lines.length) return text.slice(0, 600);

  const scored = lines.map((line) => {
    const lower = line.toLowerCase();
    let score = 0;
    for (const t of tokens) if (lower.includes(t)) score += 1;
    return { line, score };
  });
  scored.sort((a, b) => b.score - a.score || a.line.length - b.line.length);
  const kept = new Set(scored.filter((s) => s.score > 0).slice(0, maxLines).map((s) => s.line));
  const ordered = lines.filter((l) => kept.has(l)).slice(0, maxLines);
  return ordered.length ? ordered.join('\n') : lines.slice(0, 4).join('\n');
}

export const domainSearchTool = createTool({
  id: 'domain_search',
  title: 'Systematic Research',
  description:
    'Run a systematic, multi-source external research pass on a topic. It runs several ' +
    'query angles, gathers results across DISTINCT sources (one per domain where possible), ' +
    'fetches each top page, and returns the evidence-relevant text per source with its URL — ' +
    'so you can synthesize a cited answer. Use it for "调研/深度研究/带核实的系统性外部研究" ' +
    'questions where a single webSearch snippet is not enough and you need corroborated ' +
    'multi-source evidence. Provide the topic, and optionally explicit sub_queries (the ' +
    'specific angles/phrasings to search — omit to let it search the topic directly). After ' +
    'it returns, write the answer citing the source urls it gives you.',
  inputSchema: z.object({
    topic: z
      .string()
      .min(1)
      .describe('The research topic or question (full context).'),
    sub_queries: z
      .array(z.string().min(1))
      .optional()
      .describe('Explicit search angles to run (2-5 recommended). Omit to search just the topic.'),
    max_sources: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe('How many pages to fetch across sources (default 5, max 8).'),
  }),
  outputSchema: z.object({
    topic: z.string(),
    queries: z.array(z.string()),
    sources: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        domain: z.string(),
        snippet: z.string(),
        evidence: z.string(),
        fetched: z.boolean(),
      }),
    ),
    distinctDomains: z.number(),
    usefulSources: z.number(),
    note: z.string().optional(),
  }),
  execute: async ({ topic, sub_queries, max_sources = 5 }) => {
    const queries = sub_queries?.length ? sub_queries.slice(0, 5) : [topic];

    // 1) Gather candidate results across all queries.
    const candidates: { title: string; url: string; snippet: string }[] = [];
    const seenUrl = new Set<string>();
    for (const q of queries) {
      let res: { title: string; url: string; snippet: string; source?: string }[];
      try {
        res = await searchWeb(q, 6);
      } catch {
        continue;
      }
      for (const r of res) {
        if (seenUrl.has(r.url)) continue;
        seenUrl.add(r.url);
        candidates.push({ title: r.title, url: r.url, snippet: r.snippet });
      }
    }
    if (!candidates.length) {
      return {
        topic,
        queries,
        sources: [],
        distinctDomains: 0,
        usefulSources: 0,
        note: '各搜索角度都没有返回可用结果（可能网络受限或主题过窄）。可换个措辞或改用 webSearch。',
      };
    }

    // 2) Prefer DISTINCT domains (multi-source), keep the best snippet per domain.
    const byDomain = new Map<string, (typeof candidates)[number]>();
    for (const c of candidates) {
      const d = domainOf(c.url);
      const existing = byDomain.get(d);
      if (!existing || c.snippet.length > existing.snippet.length) byDomain.set(d, c);
    }
    const deduped = [...byDomain.values()].slice(0, max_sources);
    const tokens = topicTokens(topic, queries);

    // 3) Fetch each page and extract topic-relevant evidence (in parallel).
    const sources = await Promise.all(
      deduped.map(async (c): Promise<Source> => {
        let evidence = '';
        let fetched = false;
        try {
          const fr = await fetchWeb({ url: c.url, maxChars: 6000 }, {});
          if (fr.ok && fr.content.trim().length > 0) {
            fetched = true;
            evidence = extractEvidence(fr.content, tokens);
          }
        } catch {
          /* page blocked / timeout — fall back to the snippet */
        }
        return {
          title: c.title,
          url: c.url,
          domain: domainOf(c.url),
          snippet: c.snippet,
          evidence: fetched ? evidence : c.snippet,
          fetched,
        };
      }),
    );

    const distinctDomains = new Set(sources.map((s) => s.domain)).size;
    const usefulSources = sources.filter((s) => s.fetched || s.snippet.length > 0).length;

    let note: string | undefined;
    if (usefulSources < 2) {
      note = '可用来源较少，结论请谨慎并明确标注来源有限。';
    } else if (distinctDomains < 2) {
      note = '目前来源集中于少数域名，注意交叉验证；可再补一轮 sub_queries 扩大来源。';
    }

    return { topic, queries, sources, distinctDomains, usefulSources, note };
  },
});
