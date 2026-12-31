"""Keep streamed assistant text consistent with the final model message."""
from __future__ import annotations

import re


class IncompleteAnswer(RuntimeError):
    """A user-visible failure which must not replace a saved answer."""


def unfinished_link(text: str) -> bool:
    return bool(re.search(r"\]\(https?://[^)\s]*\s*\Z", text, re.I))


def continue_text(prefix: str, suffix: str) -> str:
    """Remove a repeated answer or trailing phrase at the continuation boundary."""
    if suffix.startswith(prefix):
        suffix = suffix[len(prefix):]
    else:
        for size in range(min(len(prefix), len(suffix), 1024), 3, -1):
            if prefix.endswith(suffix[:size]):
                suffix = suffix[size:]
                break
    if not suffix.strip():
        raise IncompleteAnswer("回答达到长度上限，续写未返回新内容，请分段提问。")
    return prefix + suffix


class AnswerStream:
    def __init__(self):
        self.sent = []
        self.pending = ""
        self.reason = None

    def observe(self, message):
        reason = (getattr(message, "response_metadata", None) or {}).get("finish_reason")
        if reason == "content_filter":
            raise IncompleteAnswer("模型触发内容过滤，回答未完整生成。")
        if reason:
            self.reason = reason

    def publish(self, delta: str) -> str:
        # Keep an open Markdown destination off the wire, even when the
        # closing bracket and opening parenthesis arrive in separate chunks.
        text = self.pending + delta
        start = text.rfind("](")
        if start >= 0 and ")" not in text[start:] and "\n" not in text[start:]:
            text, self.pending = text[:start], text[start:]
        elif text.endswith("]"):
            text, self.pending = text[:-1], "]"
        else:
            self.pending = ""
        if text:
            self.sent.append(text)
        return text

    def remaining(self, final: str) -> str:
        prefix = "".join(self.sent)
        if not final.startswith(prefix):
            raise IncompleteAnswer("流式输出与最终回答不一致，请重新生成。")
        return final[len(prefix):]
