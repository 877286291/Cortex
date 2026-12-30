"use client";

import type {ComponentProps} from "react";
import {Markdown as MarkdownRoot} from "@heroui-pro/react/markdown";

/**
 * Map bare tildes to the visually identical fullwidth tilde (U+FF5E).
 *
 * Why: the GFM strikethrough implementation in this render stack (micromark,
 * via remark-gfm) also matches a SINGLE `~` pair — `~text~` — while GitHub
 * itself only honors `~~text~~`. Models habitually write numeric ranges with
 * one tilde ("3~4 小时", "6~7 分钟", "20~30 小时"), and two bare tildes in
 * the same paragraph silently pair up, so everything between them renders
 * struck through. Neutralizing lone tildes (a `~` run of exactly length 1)
 * fixes that; longer runs (`~~`, real strikethrough / code-fence tildes) are
 * kept verbatim.
 */
export function sanitizeBareTildes(text: string): string {
  if (!text.includes("~")) return text;
  let out = "";
  let last = 0;
  // A tilde in a URL is part of the destination, including signed query strings.
  for (const m of text.matchAll(/https?:\/\/[^\s<>）)，。]+|~+/gi)) {
    const idx = m.index ?? 0;
    out += text.slice(last, idx);
    out += m[0].length === 1 ? "\uFF5E" : m[0];
    last = idx + m[0].length;
  }
  return out + text.slice(last);
}

type MarkdownProps = ComponentProps<typeof MarkdownRoot>;

/**
 * The app-wide Markdown renderer: the library component plus bare-tilde
 * sanitization (see above). Route ALL model/workspace markdown through this
 * instead of `@heroui-pro/react/markdown` directly, so the single-tilde
 * strikethrough quirk stays contained in one place.
 */
export function Markdown({children, ...rest}: MarkdownProps) {
  return (
    <MarkdownRoot {...rest}>
      {typeof children === "string" ? sanitizeBareTildes(children) : children}
    </MarkdownRoot>
  );
}
