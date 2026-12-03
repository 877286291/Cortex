"use client";

// Shared `@workspace`-reference and `/skill` parsing for the composer (live
// chips) and the user-message bubble (chips re-rendered from plain text).
//
// Both surfaces must agree on what a reference "is":
//   /skill  — a known skill, by name (or by its description, e.g. the
//             `answer-office-action` skill is invoked as `/答OA`, its
//             description's first line); serialized as `/<real name>` so the
//             backend's SKILL_CMD_RE (name-only, message head) resolves it.
//   @path   — a workspace file/folder, matched against the known tree with a
//             whitespace-tolerant prefix so directory names containing spaces
//             (and stray spaces in hand-typed paths) still resolve; serialized
//             as the canonical path (folders keep a trailing `/`).
import {useSyncExternalStore} from "react";

import {workspaceApi, type WorkspaceTreeNode} from "./api";

/** One referenceable workspace entry — a file OR a folder. */
export type FileRef = {path: string; name: string; isDir: boolean};

/** A skill as the tokenizer needs it (structural: matches `SkillInfo`). */
export type SkillLike = {name: string; description?: string};

export const isSpace = (ch: string | undefined): boolean => ch != null && /\s/.test(ch);

/** Flatten the workspace tree into referenceable entries (files AND folders). */
export function flattenEntries(nodes: WorkspaceTreeNode[], prefix = ""): FileRef[] {
  const out: FileRef[] = [];
  for (const n of nodes) {
    const path = prefix ? `${prefix}/${n.name}` : n.name;
    if (n.type === "dir") {
      out.push({path, name: n.name, isDir: true});
      if (n.children) out.push(...flattenEntries(n.children, path));
    } else {
      out.push({path, name: n.name, isDir: false});
    }
  }
  return out;
}

/**
 * Whitespace-tolerant prefix match: does `text` begin with `canonical`,
 * where whitespace in `canonical` is optional in the input and extra
 * whitespace in the input is ignored? Returns the index in `text` where the
 * match ends — the match must end at the end of `text` or at whitespace —
 * or null.
 */
export function flexMatchPath(text: string, canonical: string): number | null {
  let ci = 0;
  let ti = 0;
  while (ci < canonical.length) {
    const cc = canonical[ci];
    if (isSpace(cc)) {
      ci += 1; // a space in the name may be absent in the input
      continue;
    }
    if (ti > 0) while (ti < text.length && isSpace(text[ti])) ti += 1;
    if (ti >= text.length || text[ti] !== cc) return null;
    ti += 1;
    ci += 1;
  }
  if (ti === text.length) return ti;
  return isSpace(text[ti]) ? ti : null;
}

/** The longest known entry flex-matching `afterAt` (text right after an @). */
export function resolveFileRef(
  files: readonly FileRef[],
  afterAt: string,
): {file: FileRef; end: number} | null {
  let best: {file: FileRef; end: number} | null = null;
  for (const file of files) {
    const end = flexMatchPath(afterAt, file.path);
    if (end != null && (best == null || file.path.length > best.file.path.length)) {
      best = {file, end};
    }
  }
  return best;
}

const SKILL_NAME_RE = /^([一-鿿A-Za-z0-9][一-鿿A-Za-z0-9-]*)/;

/**
 * Which skill does `/query` name? Exact name first, then a name prefix, then
 * a description prefix (how users address skills, e.g. `/答OA`).
 */
export function resolveSkill<S extends SkillLike>(
  skills: readonly S[],
  query: string,
): S | undefined {
  const q = query.toLowerCase();
  if (!q) return undefined;
  const exact = skills.find((s) => s.name.toLowerCase() === q);
  if (exact) return exact;
  if (q.length < 2) return undefined;
  return (
    skills.find((s) => s.name.toLowerCase().startsWith(q)) ??
    skills.find((s) => (s.description ?? "").trim().toLowerCase().startsWith(q))
  );
}

export type ParsedSegment =
  | {type: "text"; text: string}
  | {type: "token"; text: string; value: unknown};

/**
 * Turn a plain command string (`/skill @path …`) into text/token segments.
 *
 * `allowEnd` (paste): the end of the string counts as a token boundary.
 * Typing: a token only "completes" once a space/newline follows it, so a
 * half-typed command is never stolen out from under the suggestion menu.
 */
export function tokenizePlainText(
  text: string,
  skills: readonly SkillLike[],
  files: readonly FileRef[],
  allowEnd: boolean,
): ParsedSegment[] {
  const out: ParsedSegment[] = [];
  const pushText = (s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last && last.type === "text") last.text += s;
    else out.push({type: "text", text: s});
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if ((ch === "/" || ch === "@") && (i === 0 || isSpace(text[i - 1]))) {
      if (ch === "/") {
        const m = SKILL_NAME_RE.exec(text.slice(i + 1));
        if (m) {
          const skill = resolveSkill(skills, m[1]);
          if (skill) {
            const next = i + 1 + m[1].length;
            const boundary = next >= text.length;
            if (!boundary || allowEnd) {
              out.push({type: "token", text: `/${skill.name}`, value: skill});
              // A glued name run (CJK sentence right after the command) would
              // serialize without the space the backend requires.
              if (!boundary && !isSpace(text[next])) pushText(" ");
              i = next;
              continue;
            }
          }
        }
      } else {
        const candidate = text.slice(i + 1).split(/[@\n]/)[0];
        const res = resolveFileRef(files, candidate);
        if (res) {
          const next = i + 1 + res.end;
          const boundary = next >= text.length;
          if (!boundary || allowEnd) {
            const file = res.file;
            out.push({type: "token", text: `@${file.path}${file.isDir ? "/" : ""}`, value: file});
            if (!boundary && !isSpace(text[next])) pushText(" ");
            i = next;
            continue;
          }
        }
      }
    }
    pushText(ch);
    i += 1;
  }
  return out;
}

// ── Shared entries cache (composer → message bubble) ────────────────────────
// The composer loads the workspace tree for its `@` menu; it publishes the
// flattened entries here so user-message bubbles can resolve `@` refs with
// spaces in directory names without fetching anything themselves.
let cached: FileRef[] = [];
let entriesLoaded = false;
let loadInFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function setWorkspaceEntries(list: FileRef[]) {
  cached = list;
  entriesLoaded = true;
  for (const l of listeners) l();
}

/**
 * Populate the shared cache when the composer hasn't already. The user-message
 * bubble resolves `@` refs against this cache; it must not depend on a sibling
 * composer having loaded the tree — on replay / first paint (or a composer whose
 * load failed) the cache is empty and `@` refs would render as plain text.
 * Idempotent and deduped: concurrent callers share one fetch; a failed load
 * resets so a later call can retry.
 */
export function ensureWorkspaceEntries(): void {
  if (entriesLoaded || loadInFlight) return;
  loadInFlight = (async () => {
    try {
      // depth=8 is the backend max (matches the composer) — the shallow default
      // would hide deeply nested files from the resolver.
      const tree = await workspaceApi.tree(8);
      setWorkspaceEntries(flattenEntries(tree));
    } catch {
      // offline / not signed in — leave @refs as raw text; a later call retries
    } finally {
      loadInFlight = null;
    }
  })();
}

export function getWorkspaceEntries(): FileRef[] {
  return cached;
}

export function useWorkspaceEntries(): FileRef[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => cached,
    () => cached,
  );
}
