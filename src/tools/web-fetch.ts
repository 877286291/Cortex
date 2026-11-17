import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Web page fetch — pulls the *content* of a URL and returns cleaned text.
 *
 * `webSearch` only yields engine *snippets* (title + url + short blurb), which
 * rarely contain the concrete data a question needs (e.g. a live temperature
 * lives on the weather page itself, not in the search result). This tool is
 * the follow-up: give it the best URL from the search results and it returns
 * the page's visible text, so the model can read the actual values and answer.
 *
 * Anti-bot handling: a desktop UA + `Accept: text/plain` (which many engines'
 * content pages serve as clean text) + a `Referer` hint + zh-CN language.
 * Output is truncated to a bounded length so it stays cheap in context.
 */

const MAX_TEXT = 12_000; // chars of visible text returned to the model
const MAX_DOWNLOAD = 3 * 1024 * 1024; // raw bytes fetched before trimming
const TIMEOUT_MS = 15_000;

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

/** Strip HTML to readable plain text: drop scripts/styles, tags → spaces, keep block breaks. */
function htmlToText(html: string): string {
  let h = html;
  // Mark block boundaries before removing tags so we can re-space them.
  h = h.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  h = h.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  h = h.replace(/<!--[\s\S]*?-->/g, ' ');
  h = h.replace(/<\/(p|div|li|tr|h[1-6]|section|article|br)>/gi, '\n');
  h = h.replace(/<[^>]*>/g, ' ');
  h = decodeEntities(h);
  // Normalize whitespace: collapse spaces per line, drop blank-heavy lines.
  const lines = h
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);
  return lines.join('\n');
}

function looksLikeHtml(raw: string): boolean {
  const head = raw.slice(0, 500).toLowerCase();
  return head.includes('<html') || head.includes('<!doctype') || head.includes('<body');
}

function isUseful(raw: string): boolean {
  // Heuristic: a real page has some length and letters (not a 302 stub / captcha).
  if (raw.length < 200) return false;
  const letters = (raw.match(/[a-zA-Z\u4e00-\u9fff]/g) || []).length;
  return letters > 40;
}

export const fetchWebTool = createTool({
  id: 'fetchWeb',
  title: 'Fetch Web Page',
  description:
    'Fetch a web page by URL and return its visible text content (tags stripped, truncated). ' +
    'Use this AFTER webSearch to read the full content of a specific result (e.g. a weather page, ' +
    'an article, a product spec) when the search snippet alone is too short to answer precisely. ' +
    'Pass the most relevant URL from the search results. Returns a short summary-style text plus a flag ' +
    'if the page was unreachable or bot-blocked.',
  inputSchema: z.object({
    url: z.string().url().describe('Absolute http(s) URL to fetch'),
    maxChars: z
      .number()
      .int()
      .min(500)
      .max(30_000)
      .optional()
      .describe('Max characters of text to return (default 12000, max 30000)'),
  }),
  outputSchema: z.object({
    url: z.string(),
    finalUrl: z.string(),
    ok: z.boolean(),
    note: z.string().optional(),
    content: z.string(),
  }),
  execute: async ({ url, maxChars = MAX_TEXT }) => {
    const cap = Math.min(maxChars, MAX_TEXT);
    try {
      const referer = (() => {
        try {
          const u = new URL(url);
          return `https://${u.host}/`;
        } catch {
          return url;
        }
      })();

      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          accept: 'text/plain, text/html;q=0.9, */*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          referer,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok) {
        return {
          url,
          finalUrl: res.url ?? url,
          ok: false,
          note: `HTTP ${res.status} ${res.statusText}`,
          content: '',
        };
      }

      // Stream up to MAX_DOWNLOAD bytes to bound memory.
      const reader = res.body?.getReader();
      if (!reader) {
        return { url, finalUrl: res.url ?? url, ok: false, note: 'empty body', content: '' };
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(Buffer.from(value));
          size += value.length;
          if (size >= MAX_DOWNLOAD) break;
        }
      }
      await reader.cancel().catch(() => {});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!isUseful(raw)) {
        return {
          url,
          finalUrl: res.url ?? url,
          ok: false,
          note: 'page unreachable or blocked (too small / no readable text)',
          content: raw.slice(0, 300),
        };
      }

      const text = looksLikeHtml(raw) || contentType.includes('html')
        ? htmlToText(raw)
        : raw;
      const truncated = text.length > cap;
      return {
        url,
        finalUrl: res.url ?? url,
        ok: true,
        note: truncated ? `content truncated to ${cap} chars` : undefined,
        content: text.slice(0, cap),
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        url,
        finalUrl: url,
        ok: false,
        note: `fetch failed: ${msg}`,
        content: '',
      };
    }
  },
});
