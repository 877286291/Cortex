import {createElement, Fragment, isValidElement, type ComponentProps, type HTMLAttributes} from "react";
import type {Components, ExtraProps} from "react-markdown";

type LinkProps = ComponentProps<"a"> & ExtraProps;

// GFM autolinks start at the URL itself. Explicit links start at '[' or '<',
// and can legitimately contain punctuation in their destination.
function isBareUrl({node, children}: LinkProps) {
  return typeof children === "string" && /^https?:\/\//i.test(children) &&
    node?.position && node.position.start.offset === node.children[0]?.position?.start.offset;
}

function proseStart(url: string) {
  const index = url.search(/[，。；！？、：）】》”’]/);
  return index < 0 ? url.length : index;
}

function AnswerLink({node, children, href, ...rest}: LinkProps) {
  if (typeof children !== "string" || children.length < 64 || !/^https?:\/\//i.test(children) ||
      !href || !/^https?:\/\//i.test(href)) {
    return createElement("a", {...rest, href}, children);
  }

  const end = isBareUrl({node, children}) ? proseStart(children) : children.length;
  const target = end < children.length ? children.slice(0, end) : href;
  let host;
  try {
    host = new URL(target).hostname.replace(/^www\./i, "");
  } catch {
    return createElement("a", {...rest, href}, children);
  }

  const link = createElement("a", {...rest, href: target, className: "cortex-source-link"},
    createElement("span", null, host));
  return end < children.length ? createElement(Fragment, null, link, children.slice(end)) : link;
}

// An unfinished [label](url is parsed as two siblings: text ending in
// "[label](" and a GFM autolink. Only join that pair, leaving code and
// complete links to the Markdown parser. Never follow a partial destination.
function AnswerText({node, children, ...rest}: HTMLAttributes<HTMLElement> & ExtraProps) {
  const tag = node!.tagName;
  if (!Array.isArray(children)) return createElement(tag, rest, children);

  const parts = children.slice();
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1];
    const link = parts[i];
    if (typeof prev !== "string" || !isValidElement<LinkProps>(link) ||
        link.type !== AnswerLink || !isBareUrl(link.props)) continue;
    const label = /\[([^\[\]\n]+)\]\(\s*$/.exec(prev);
    if (!label) continue;
    const raw = String(link.props.children);
    parts[i - 1] = prev.slice(0, label.index) + label[1];
    parts[i] = raw.slice(proseStart(raw));
  }
  return createElement(tag, rest, parts);
}

export const answerLinks = {
  a: AnswerLink,
  p: AnswerText, li: AnswerText, td: AnswerText, th: AnswerText,
  h1: AnswerText, h2: AnswerText, h3: AnswerText, h4: AnswerText, h5: AnswerText, h6: AnswerText,
  strong: AnswerText, em: AnswerText, del: AnswerText,
} satisfies Components;
