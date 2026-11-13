import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * A safe, deterministic math tool.
 *
 * Evaluates a small subset of arithmetic expressions using a hand-rolled
 * recursive-descent parser (no `eval`, no code injection). Supports:
 *   + - * / % ^  parentheses  unary minus  decimal numbers
 */

type Tok = { type: 'num'; value: number } | { type: 'op'; value: string };

function tokenize(input: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  const s = input.replace(/\s+/g, '');
  while (i < s.length) {
    const c = s[i];
    if (/[0-9.]/.test(c)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      const raw = s.slice(i, j);
      if ((raw.match(/\./g) ?? []).length > 1) throw new Error(`Invalid number "${raw}"`);
      tokens.push({ type: 'num', value: Number(raw) });
      i = j;
      continue;
    }
    if ('+-*/%^()'.includes(c)) {
      tokens.push({ type: 'op', value: c });
      i++;
      continue;
    }
    throw new Error(`Unexpected character "${c}"`);
  }
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(private tokens: Tok[]) {}

  peek(): Tok | undefined {
    return this.tokens[this.pos];
  }
  next(): Tok | undefined {
    return this.tokens[this.pos++];
  }

  parse(): number {
    const v = this.additive();
    if (this.pos < this.tokens.length) throw new Error('Trailing tokens in expression');
    return v;
  }

  private additive(): number {
    let left = this.multiplicative();
    for (;;) {
      const t = this.peek();
      if (t?.type === 'op' && (t.value === '+' || t.value === '-')) {
        this.next();
        const right = this.multiplicative();
        left = t.value === '+' ? left + right : left - right;
      } else return left;
    }
  }

  private multiplicative(): number {
    let left = this.power();
    for (;;) {
      const t = this.peek();
      if (t?.type === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        this.next();
        const right = this.power();
        if (t.value === '*') left = left * right;
        else if (t.value === '/') {
          if (right === 0) throw new Error('Division by zero');
          left = left / right;
        } else left = left % right;
      } else return left;
    }
  }

  // right-assoc
  private power(): number {
    const base = this.unary();
    const t = this.peek();
    if (t?.type === 'op' && t.value === '^') {
      this.next();
      const exp = this.power();
      return Math.pow(base, exp);
    }
    return base;
  }

  private unary(): number {
    const t = this.peek();
    if (t?.type === 'op' && (t.value === '-' || t.value === '+')) {
      this.next();
      const v = this.unary();
      return t.value === '-' ? -v : v;
    }
    return this.primary();
  }

  private primary(): number {
    const t = this.next();
    if (!t) throw new Error('Unexpected end of expression');
    if (t.type === 'num') return t.value;
    if (t.type === 'op' && t.value === '(') {
      const v = this.additive();
      const close = this.next();
      if (!close || close.type !== 'op' || close.value !== ')') {
        throw new Error('Missing closing parenthesis');
      }
      return v;
    }
    throw new Error(`Unexpected token "${(t as { value: string }).value}"`);
  }
}

function round(n: number): number {
  return Math.round(n * 1e10) / 1e10;
}

export const calculatorTool = createTool({
  id: 'calculator',
  title: 'Calculator',
  description:
    'Evaluate an arithmetic expression. Supports + - * / % ^ (power), parentheses, unary minus, and decimals. Returns the numeric result as a string. Use for any math the model should not do by hand.',
  inputSchema: z.object({
    expression: z
      .string()
      .min(1)
      .describe('The arithmetic expression, e.g. "(3 + 5) * 2 ^ 3 / 4"'),
  }),
  outputSchema: z.object({
    expression: z.string(),
    result: z.string(),
  }),
  execute: async ({ expression }) => {
    const parser = new Parser(tokenize(expression));
    const result = parser.parse();
    if (!Number.isFinite(result)) {
      throw new Error('Result is not a finite number');
    }
    return { expression, result: String(round(result)) };
  },
});
