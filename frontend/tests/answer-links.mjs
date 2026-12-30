import assert from "node:assert/strict";
import test from "node:test";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import {answerLinks} from "../src/components/answer-links.ts";

const url = "https://www.so.com/link?m=" + "ab01Z".repeat(2300) + "&lang=zh#part";
const escaped = url.replace("&", "&amp;");
function render(text) {
  return renderToStaticMarkup(createElement(Markdown, {components: answerLinks, remarkPlugins: [gfm]}, text));
}

test("a streaming citation shows its label until the target closes", () => {
  for (const partial of [url.slice(0, 25), url]) {
    assert.equal(render(`据[IT之家报道](${partial}`), "<p>据IT之家报道</p>");
  }
  assert.equal(render(`据[IT之家报道](${url})`), `<p>据<a href="${escaped}">IT之家报道</a></p>`);
});

test("keep prose after an unfinished citation, including in lists and tables", () => {
  const line = `据[IT之家报道](${url}，后续内容。`;
  for (const text of [line, `- ${line}`, `| 来源 |\n|---|\n| ${line} |`]) {
    const html = render(text);
    assert.ok(html.includes("据IT之家报道，后续内容。"));
    assert.doesNotMatch(html, /https?:/);
  }
});

test("compact long raw URLs, keep the real destination and separate adjacent Chinese prose", () => {
  for (const text of [url, `<${url}>`, `[${url}](${url})`, `${url}，下文`]) {
    const html = render(text);
    assert.ok(html.includes(`href="${escaped}"`));
    assert.match(html, />so\.com</);
    assert.ok(!html.replace(/<[^>]*>/g, "").includes("ab01Z"));
    if (text.endsWith("下文")) assert.ok(html.endsWith("</a>，下文</p>"));
  }
});

test("keep short links, explicit destinations, formatted labels and literal code intact", () => {
  assert.equal(render("https://ex.org"), '<p><a href="https://ex.org">https://ex.org</a></p>');
  assert.match(render(`[**来源**](${url}，a)`), /%EF%BC%8Ca"><strong>来源<\/strong>/);
  const sample = `[IT之家](${url}`;
  for (const text of ["`" + sample + "`", "```\n" + sample + "\n```"]) {
    assert.ok(render(text).includes("<code>[IT之家](" + escaped));
  }
});
