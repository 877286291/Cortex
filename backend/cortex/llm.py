"""OpenAI-compatible model access (mirrors src/llm.ts)."""
from __future__ import annotations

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


def main_model() -> ChatOpenAI:
    return _model(config.DEFAULT_MODEL)


def planner_model() -> ChatOpenAI:
    return _model(config.PLANNER_MODEL)


LLM_INFO = {"base_url": config.MODEL_BASE_URL, "default_model": config.DEFAULT_MODEL}
