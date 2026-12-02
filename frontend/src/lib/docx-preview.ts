/**
 * In-browser .docx → HTML (mammoth). The package's main entry is Node-only
 * (it imports fs/unzip), so we load the self-contained pre-bundled UMD build
 * instead — no server-side conversion, no PDF: the original file's text,
 * headings, lists, tables and images render directly as HTML.
 */
// @ts-expect-error — the pre-bundled UMD build ships no type declarations.
import * as mammothModule from "mammoth/mammoth.browser.min.js";

const mammoth = (mammothModule as {default?: unknown}).default ?? mammothModule;

export interface DocxHtmlResult {
  value: string;
  messages: {type: string; message: string}[];
}

export async function docxToHtml(arrayBuffer: ArrayBuffer): Promise<DocxHtmlResult> {
  const res = (await (
    mammoth as {
      convertToHtml: (input: {arrayBuffer: ArrayBuffer}) => Promise<DocxHtmlResult>;
    }
  ).convertToHtml({arrayBuffer})) as DocxHtmlResult;
  return {value: res.value ?? "", messages: res.messages ?? []};
}
