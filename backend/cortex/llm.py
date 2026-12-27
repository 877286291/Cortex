"""OpenAI-compatible model access (mirrors src/llm.ts)."""
from __future__ import annotations

import contextvars
from functools import lru_cache
from typing import Any, Mapping

from langchain_core.messages import AIMessageChunk
from langchain_openai import ChatOpenAI
from langchain_openai.chat_models import base as _lco_base

from . import config

# vLLM streams the model's chain-of-thought in a non-standard
# ``reasoning_content`` delta field; LangChain's delta converter silently drops
# unknown fields. Patch it so the reasoning text rides along in
# ``additional_kwargs`` — the coordinator then streams it to the frontend as
# AG-UI REASONING_* events (rendered as the "thinking process" block).
_orig_convert_delta = _lco_base._convert_delta_to_message_chunk


def _convert_delta_with_reasoning(_dict: Mapping[str, Any], default_class):
    chunk = _orig_convert_delta(_dict, default_class)
    rc = _dict.get("reasoning_content")
    if rc and isinstance(chunk, AIMessageChunk):
        chunk.additional_kwargs["reasoning_content"] = rc
    return chunk


_lco_base._convert_delta_to_message_chunk = _convert_delta_with_reasoning


def _base_url() -> str:
    return config.MODEL_BASE_URL.rstrip("/") + "/v1"


@lru_cache(maxsize=4)
def _model(name: str) -> ChatOpenAI:
    return ChatOpenAI(
        base_url=_base_url(),
        model=name,
        api_key=config.MODEL_API_KEY,
        timeout=120.0,
        max_retries=1,
        # Stream the final usage chunk so on_chat_model_end carries
        # usage_metadata — the logs then show whether a "thinking with no
        # answer" turn burned through its token budget (finish by length).
        stream_usage=True,
    )


# Per-run model pin: the composer's picker sends `model` in the run payload;
# the coordinator pins it at run start, and every main_model() call in that
# run (conversation model, delegation workers, compression summarizer) uses
# it. Unset/None falls back to the deployment default (config.DEFAULT_MODEL).
# Same contextvar pattern as identity.set_auto_approve — async generators and
# the tool tasks they spawn all inherit the value from the request task.
_run_model: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "cortex_run_model", default=None)


def set_run_model(name: str | None) -> None:
    _run_model.set(name)


# Per-run thinking config (composer picker): {"enable": bool|None,
# "effort": str|None}. Applied on top of the pinned model in main_model().
# Same contextvar pattern as _run_model — async generators and the tool tasks
# they spawn inherit it from the request task.
_run_thinking: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "cortex_run_thinking", default=None)


def set_run_thinking(enable: bool | None, effort: str | None) -> None:
    _run_thinking.set({"enable": enable, "effort": effort})


def main_model() -> ChatOpenAI:
    model = _model(_run_model.get() or config.DEFAULT_MODEL)
    thinking = _run_thinking.get()
    if not thinking:
        return model
    kwargs: dict[str, Any] = {}
    effort = thinking.get("effort")
    if effort:
        # OpenAI-compatible field; sglang validates it (low/medium/xhigh).
        kwargs["reasoning_effort"] = effort
    enable = thinking.get("enable")
    if enable is not None:
        # Qwen3 hybrid-mode switch rides in the request body; ChatOpenAI has no
        # first-class field for it, so extra_body is the passthrough.
        kwargs["extra_body"] = {"chat_template_kwargs": {"enable_thinking": enable}}
    return model.bind(**kwargs) if kwargs else model
