"""OpenAI-compatible model access (mirrors src/llm.ts)."""
from __future__ import annotations

import asyncio
import contextvars

import httpx
from functools import lru_cache
from typing import Any, Mapping

from langchain_core.messages import AIMessageChunk
from langchain_openai import ChatOpenAI
from langchain_openai.chat_models import base as _lco_base

from . import config, identity, model_registry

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


class TaskModel(ChatOpenAI):
    """Meter the underlying call once, including summaries and delegated agents."""
    def _reserve(self, messages, kwargs):
        from .background_runs import current_run
        job = current_run()
        if job and job.meter:
            hold = job.meter.prepare(self, messages, kwargs)
            if job.recovery:
                # A crash before the provider reports usage must not refund a call.
                job.persist()
            return hold

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        hold = self._reserve(messages, kwargs)
        usage = None
        truncated = False
        try:
            result = await super()._agenerate(messages, stop=stop, run_manager=run_manager, **kwargs)
            if hold and result.generations:
                usage = result.generations[0].message.usage_metadata
                truncated = (result.generations[0].generation_info or {}).get("finish_reason") == "length"
            return result
        finally:
            if hold:
                hold.settle(usage, truncated=truncated)

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        hold = self._reserve(messages, kwargs)
        usage = None
        truncated = False
        try:
            async for chunk in super()._astream(messages, stop=stop, run_manager=run_manager, **kwargs):
                if hold:
                    usage = chunk.message.usage_metadata or usage
                    truncated |= (chunk.generation_info or {}).get("finish_reason") == "length"
                yield chunk
        finally:
            if hold:
                hold.settle(usage, truncated=truncated)


def _base_url() -> str:
    return config.MODEL_BASE_URL.rstrip("/") + "/v1"


@lru_cache(maxsize=16)
def _model(name: str, enable: bool | None, effort: str | None) -> ChatOpenAI:
    # LangGraph rebinds tools, replacing kwargs set via model.bind().
    # Keep thinking options on the underlying model instead.
    return TaskModel(
        base_url=_base_url(),
        model=name,
        reasoning_effort=effort if enable is not False else None,
        extra_body=({"chat_template_kwargs": {"enable_thinking": enable}}
                    if enable is not None else None),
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
    _custom.set(None)
    _options.set(None)
    if name and name not in config.MODEL_CHOICES:
        name, endpoint, token, options = model_registry.resolve(identity.user_id(), name)
        if endpoint:
            _options.set(options)
            _custom.set(_external_model(name, endpoint, token))
    _run_model.set(name)


_options: contextvars.ContextVar[model_registry.Options | None] = contextvars.ContextVar(
    "cortex_model_options", default=None)


def run_options():
    return _options.get()


_custom: contextvars.ContextVar[ChatOpenAI | None] = contextvars.ContextVar(
    "cortex_external_model", default=None)


def _external_model(name, endpoint, token):
    async def pin(request):
        await asyncio.to_thread(model_registry.pin_destination, request)

    # Independent providers need standard Chat Completions parameters only.
    return TaskModel(
        base_url=endpoint, api_key=token or "no-key", model=name,
        timeout=120.0, max_retries=1, use_responses_api=False,
        http_client=httpx.Client(trust_env=False, follow_redirects=False,
                                 event_hooks={"request": [model_registry.pin_destination]}),
        http_async_client=httpx.AsyncClient(trust_env=False, follow_redirects=False,
                                            event_hooks={"request": [pin]}),
    )


# Per-run thinking config (composer picker): {"enable": bool|None,
# "effort": str|None}. Applied on top of the pinned model in main_model().
# Same contextvar pattern as _run_model — async generators and the tool tasks
# they spawn inherit it from the request task.
_run_thinking: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "cortex_run_thinking", default=None)


def set_run_thinking(enable: bool | None, effort: str | None) -> None:
    _run_thinking.set({"enable": enable, "effort": effort})
    if (custom := _custom.get()) is not None:
        # Send no reasoning parameters unless the user or provider selected an effort.
        extra = None
        if enable is False:
            if "qwen" in custom.model_name.lower():
                extra = {"chat_template_kwargs": {"enable_thinking": False}}
            else:
                effort = "none"
        _custom.set(custom.model_copy(update={"reasoning_effort": effort, "extra_body": extra}))


def main_model() -> ChatOpenAI:
    if (custom := _custom.get()) is not None:
        return custom
    thinking = _run_thinking.get() or {}
    return _model(_run_model.get() or config.DEFAULT_MODEL,
                  thinking.get("enable"), thinking.get("effort"))
