"""Run-scoped admission and accounting for OpenAI-compatible model calls."""
from __future__ import annotations

import json
import time
from decimal import Decimal

from pydantic import BaseModel, Field, model_validator


class Limits(BaseModel, extra="forbid", strict=True, allow_inf_nan=False):
    maxTokens: int | None = Field(None, ge=1, le=100_000_000)
    timeoutSeconds: int | None = Field(None, ge=1, le=86400)
    maxCost: float | None = Field(None, ge=0.000001, le=1_000_000)
    inputPerMillion: float | None = Field(None, ge=0, le=1_000_000)
    outputPerMillion: float | None = Field(None, ge=0, le=1_000_000)

    @model_validator(mode="after")
    def rates(self):
        prices = self.inputPerMillion, self.outputPerMillion
        if self.maxCost is not None or any(p is not None for p in prices):
            if None in prices or not any(prices):
                raise ValueError("请同时填写每百万输入和输出 Token 的单价，至少一项大于零")
        return self


class BudgetExceeded(Exception):
    pass


class Reservation:
    def __init__(self, meter, prompt, limit, constrained_by):
        self.meter, self.prompt, self.limit = meter, prompt, limit
        self.closed = False
        self.constrained_by = constrained_by

    def settle(self, usage, *, truncated=False):
        if self.closed:
            return
        self.closed = True
        meter = self.meter
        if usage and usage.get("input_tokens", 0) > 0 and usage.get("output_tokens", -1) >= 0:
            meter.inputs += usage["input_tokens"] - self.prompt
            meter.outputs += usage["output_tokens"] - self.limit
        else:
            # Missing final stream chunk or interrupted request. Keep its
            # reservation charged rather than making it available a second time.
            meter.estimated = True
        meter.inflight -= 1
        if meter.limits.maxTokens and meter.inputs + meter.outputs > meter.limits.maxTokens:
            meter.reject("Token")
        if meter.ceiling is not None and meter.spent > meter.ceiling:
            meter.reject("费用")
        if truncated and self.constrained_by:
            meter.reject(self.constrained_by)


class Meter:
    """All children share this object. Reservation has no await between check and debit."""
    def __init__(self, limits, previous=None):
        self.limits = limits
        self.ceiling = Decimal(str(limits.maxCost)) * 1_000_000 if limits.maxCost is not None else None
        self.input_rate = Decimal(str(limits.inputPerMillion or 0))
        self.output_rate = Decimal(str(limits.outputPerMillion or 0))
        previous = previous or {}
        self.calls = previous.get("calls", 0)
        self.inputs = previous.get("inputTokens", 0)
        self.outputs = previous.get("outputTokens", 0)
        self.estimated = previous.get("estimated", False)
        self.elapsed = previous.get("elapsedMs", 0)
        self.inflight = 0
        self.start = None
        self.reason = None

    @property
    def spent(self):
        return self.inputs * self.input_rate + self.outputs * self.output_rate

    def reject(self, reason):
        self.reason = reason
        raise BudgetExceeded(f"本次任务的{reason}预算不足，已停止。请检查用量或调整预算后重试。")

    def reserve(self, prompt, requested=None):
        if self.reason:
            self.reject(self.reason)
        limit = requested or 8192
        constrained_by = None
        if self.limits.maxTokens:
            available = self.limits.maxTokens - self.inputs - self.outputs - prompt
            if available < limit:
                limit, constrained_by = available, "Token"
            if limit < 1:
                self.reject("Token")
        if self.ceiling is not None:
            available = self.ceiling - self.spent - prompt * self.input_rate
            if available < self.output_rate:
                self.reject("费用")
            if available < self.output_rate * limit:
                limit, constrained_by = int(available / self.output_rate), "费用"
        self.calls += 1
        self.inflight += 1
        self.inputs += prompt
        self.outputs += limit
        return Reservation(self, prompt, limit, constrained_by)

    def prepare(self, model, messages, kwargs):
        payload = model._get_request_payload(messages, **kwargs)
        # A portable conservative estimate including tool schemas. Provider
        # tokenizers and hidden chat templates differ. Reconcile against usage.
        prompt = len(json.dumps(payload, ensure_ascii=False, default=str).encode()) + 128
        hold = self.reserve(prompt, payload.get("max_completion_tokens") or payload.get("max_tokens"))
        if self.limits.maxTokens or self.ceiling is not None:
            kwargs.pop("max_tokens", None)
            kwargs["max_completion_tokens"] = hold.limit
        return hold

    def summary(self):
        elapsed = self.elapsed
        if self.start is not None:
            elapsed += int((time.monotonic() - self.start) * 1000)
        return dict(inputTokens=self.inputs, outputTokens=self.outputs, totalTokens=self.inputs + self.outputs,
                    cost=float(self.spent / 1_000_000) if self.limits.inputPerMillion is not None else None,
                    estimated=self.estimated or bool(self.inflight), calls=self.calls, elapsedMs=elapsed,
                    stoppedBy=self.reason, limits=self.limits.model_dump(exclude_none=True))
