"""OpenAI-compatible model access (mirrors src/llm.ts)."""
from __future__ import annotations

from functools import lru_cache

from langchain_openai import ChatOpenAI

from . import config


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
    )


def main_model() -> ChatOpenAI:
    return _model(config.DEFAULT_MODEL)


def planner_model() -> ChatOpenAI:
    return _model(config.PLANNER_MODEL)


LLM_INFO = {"base_url": config.MODEL_BASE_URL, "default_model": config.DEFAULT_MODEL}
