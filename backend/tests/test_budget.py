import asyncio
import json
import pytest

from cortex import background_runs as runs, config, identity, task_store
from cortex.budget import Limits, Meter, BudgetExceeded


def test_parallel_requests_reserve_across_the_same_task_then_settle():
    meter = Meter(Limits(maxTokens=1200, maxCost=0.002, inputPerMillion=1, outputPerMillion=3))
    first = meter.reserve(200, 400)
    second = meter.reserve(300)
    assert second.limit == 100
    with pytest.raises(BudgetExceeded, match="费用"):
        meter.reserve(1)
    first.settle(dict(input_tokens=100, output_tokens=200))
    second.settle(dict(input_tokens=200, output_tokens=50))
    info = meter.summary()
    assert info["totalTokens"] == 550 and info["cost"] == 0.00105
    assert info["calls"] == 2


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "TASK_DB", tmp_path / "tasks.db")
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path / "work")
    task_store.initialize()


def test_deadline_ends_run_and_releases_worker(home):
    async def source(*args):
        await asyncio.sleep(2)
        yield runs.event(dict(type="RUN_FINISHED"))

    async def scenario():
        identity.set_identity("alice", "Alice", True)
        job = runs.start("alice", "limited", "one", {"budget": {"timeoutSeconds": 1}}, source)
        await job.worker
        last = json.loads(job.chunks[-1][6:])
        assert last["type"] == "RUN_ERROR" and "时间" in last["message"]
        assert ("alice", "limited") not in runs.active
        stored = task_store.history("alice", True)[0]
        assert stored["status"] == "failed" and stored["usage"]["stoppedBy"] == "时间"

    asyncio.run(scenario())


def test_missing_usage_and_restart_do_not_return_debit():
    limits = Limits(maxTokens=1024)
    meter = Meter(limits)
    request = meter.reserve(600, 100)
    request.settle(None)
    summary = meter.summary()
    assert summary["estimated"] and summary["totalTokens"] == 700
    restarted = Meter(limits, summary)
    assert restarted.reserve(200).limit == 124


@pytest.mark.parametrize("bad", [dict(maxTokens=-1), dict(timeoutSeconds=True), dict(maxCost=1),
    dict(maxCost=1, inputPerMillion=0, outputPerMillion=0), dict(timeoutSeconds=0), dict(maxCost=float("inf"))])
def test_invalid_budget_rejected(bad):
    with pytest.raises(ValueError):
        Limits(**bad)


@pytest.mark.parametrize("limits,reason", [
    (Limits(maxTokens=120), "Token"),
    (Limits(maxCost=0.00016, inputPerMillion=1, outputPerMillion=3), "费用"),
])
def test_truncation_from_reduced_output_limit_reports_budget_after_settlement(limits, reason):
    meter = Meter(limits)
    hold = meter.reserve(100, 300)
    assert hold.limit == 20
    with pytest.raises(BudgetExceeded, match=reason):
        hold.settle(dict(input_tokens=80, output_tokens=20), truncated=True)
    assert meter.summary()["stoppedBy"] == reason
    assert meter.summary()["totalTokens"] == 100


def test_provider_output_limit_is_not_a_budget_failure():
    meter = Meter(Limits(maxTokens=500))
    meter.reserve(100, 20).settle(dict(input_tokens=80, output_tokens=20), truncated=True)
    assert meter.summary()["stoppedBy"] is None
