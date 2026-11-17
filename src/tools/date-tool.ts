import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Date & time tool.
 *
 * The model has no clock — without this it cannot resolve "今天 / 明天 / 下周一 /
 * 3 天后 / 两周前" or convert timezones. It always returns the current server
 * time (so the model is never blind to "now"), plus an optional computed
 * result for the requested operation.
 *
 * Timezone handling uses the IANA database via Intl, so "toTimezone" accepts
 * e.g. "Asia/Shanghai", "America/New_York".
 */

const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local server-time string, e.g. 2026-11-16 15:49:03 周一. */
function fmtLocal(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${WD[d.getDay()]}`;
}

/** UTC offset label like UTC+8 / UTC+5:30. */
function tzOffset(d: Date): string {
  const mins = -d.getTimezoneOffset();
  const sign = mins < 0 ? '-' : '+';
  const a = Math.abs(mins);
  return `UTC${sign}${Math.floor(a / 60)}${a % 60 ? ':' + pad(a % 60) : ''}`;
}

/** Local (server-tz) date-only string, e.g. 2026-11-16 — no UTC shift. */
function fmtDateOnly(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Render a date in a target IANA timezone, e.g. 2026-11-16 03:49 (America/New_York). */
function fmtInTz(d: Date, tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    // Some engines emit hours in the 24–25 range under hour12:false (a quirk of
    // the "h24" cycle where 00:xx becomes 24:xx). Normalize to 00–23.
    const hour = String((parseInt(get('hour'), 10) % 24).toString().padStart(2, '0'));
    return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')} (${tz})`;
  } catch {
    return `invalid timezone: ${tz}`;
  }
}

/** Parse a user-supplied date string (ISO or common forms) into a Date, or null. */
function parseDate(s: string): Date | null {
  const t = s.trim();
  if (!t) return null;
  // ISO-ish / space separated / YYYY-MM-DD[ HH:mm[:ss]]
  const m = t.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (m) {
    const [, y, mo, d, h, mi, sec] = m;
    return new Date(+y, +mo - 1, +d, +(h ?? 0), +(mi ?? 0), +(sec ?? 0));
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dayDiffDays(a: Date, b: Date): number {
  const ms = b.getTime() - a.getTime();
  return Math.round(ms / 86_400_000);
}

export const dateTool = createTool({
  id: 'date',
  title: 'Date & Time',
  description:
    'Date/time helper. Always returns the current server date & time. Also computes: ' +
    '(shift) add/subtract days/weeks/months/years to a date, (difference) days between two dates, ' +
    '(nextWeekday) the next date that is a given weekday, (timezone) a date expressed in a target ' +
    'IANA timezone. Use for "今天/明天/下周一/3天后/两周前", scheduling, or any relative-date math ' +
    'you should not do by hand. Do not guess dates from memory — call this first.',
  inputSchema: z.object({
    action: z
      .enum(['now', 'shift', 'difference', 'nextWeekday', 'timezone'])
      .describe('Which operation to perform'),
    base: z
      .string()
      .optional()
      .describe("Date to operate on (ISO like 2026-12-01, or 'YYYY-MM-DD HH:mm'); defaults to now. Used by shift/nextWeekday/timezone."),
    addDays: z.number().int().optional().describe('shift: days to add (negative = subtract)'),
    addWeeks: z.number().int().optional().describe('shift: weeks to add'),
    addMonths: z.number().int().optional().describe('shift: months to add'),
    addYears: z.number().int().optional().describe('shift: years to add'),
    from: z.string().optional().describe('difference: start date'),
    to: z.string().optional().describe('difference: end date'),
    weekday: z
      .number()
      .int()
      .min(0)
      .max(6)
      .optional()
      .describe('nextWeekday: target weekday, 0=周日 1=周一 … 6=周六'),
    toTimezone: z.string().optional().describe('timezone: IANA tz, e.g. Asia/Shanghai, America/New_York'),
  }),
  outputSchema: z.object({
    now: z.string(),
    nowISO: z.string(),
    serverTimezone: z.string(),
    result: z.string().nullable(),
    resultISO: z.string().nullable(),
    note: z.string().optional(),
  }),
  execute: async ({ action, base, addDays = 0, addWeeks = 0, addMonths = 0, addYears = 0, from, to, weekday, toTimezone }) => {
    const now = new Date();
    const out = {
      now: fmtLocal(now),
      nowISO: now.toISOString(),
      serverTimezone: tzOffset(now),
      result: null as string | null,
      resultISO: null as string | null,
    };

    const resolveBase = (): Date | null => (base ? parseDate(base) : now);

    switch (action) {
      case 'now':
        out.result = fmtLocal(now);
        out.resultISO = now.toISOString();
        break;

      case 'shift': {
        const b = resolveBase();
        if (!b) return { ...out, note: 'could not parse base date' };
        const d = new Date(b);
        if (addYears) d.setFullYear(d.getFullYear() + addYears);
        if (addMonths) d.setMonth(d.getMonth() + addMonths);
        if (addWeeks) d.setDate(d.getDate() + addWeeks * 7);
        if (addDays) d.setDate(d.getDate() + addDays);
        out.result = fmtLocal(d);
        out.resultISO = d.toISOString();
        break;
      }

      case 'difference': {
        const a = from ? parseDate(from) : null;
        const b = to ? parseDate(to) : null;
        if (!a || !b) return { ...out, note: 'difference needs both from and to (parseable dates)' };
        const days = dayDiffDays(a, b);
        const secs = Math.round((b.getTime() - a.getTime()) / 1000);
        out.result = `${Math.abs(days)} 天（${fmtDateOnly(a)} → ${fmtDateOnly(b)}，共 ${Math.abs(secs)} 秒）`;
        break;
      }

      case 'nextWeekday': {
        if (weekday == null) return { ...out, note: 'nextWeekday needs weekday (0=周日 … 6=周六)' };
        const b = resolveBase();
        if (!b) return { ...out, note: 'could not parse base date' };
        const d = new Date(b);
        // advance at least one day, then to the target weekday
        d.setDate(d.getDate() + 1);
        while (d.getDay() !== weekday) d.setDate(d.getDate() + 1);
        out.result = `${fmtLocal(d)}（${fmtDateOnly(b)} 之后最近的一个${WD[weekday]}）`;
        out.resultISO = d.toISOString();
        break;
      }

      case 'timezone': {
        const tz = toTimezone?.trim();
        if (!tz) return { ...out, note: 'timezone action needs toTimezone (IANA, e.g. Asia/Shanghai)' };
        const b = resolveBase();
        if (!b) return { ...out, note: 'could not parse base date' };
        out.result = fmtInTz(b, tz);
        out.resultISO = b.toISOString();
        break;
      }
    }
    return out;
  },
});
