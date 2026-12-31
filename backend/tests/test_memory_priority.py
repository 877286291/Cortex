import asyncio
import time
from unittest.mock import AsyncMock

import pytest

from cortex import config, stores
from cortex.agents import auto_memory


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "WORKSPACE_BASE", tmp_path)


def test_recall_budget_and_aliases():
    for i in range(30):
        stores.save_fact("one", f"项目{i}", "每日任务")
    stores.save_fact("one", "昵称", "阿哲")
    stores.save_fact("one", "称呼", "小张")
    stores.save_fact("one", "账单", "周五核对")
    stores.save_fact("two", "账单", "其他账号")
    facts = stores.recall_facts("one", "账单怎么处理", budget=20)
    assert facts == [{"key": "账单", "value": "周五核对"}, {"key": "称呼", "value": "小张"}]
    assert "阿哲" not in stores.read_profile("one")["content"]
    assert not stores.recall_facts("one", "不要使用长期记忆")
    assert stores.delete_fact("one", "昵称")["changed"]


def test_stale_automatic_save_cannot_overwrite_correction_or_resurrect_deleted_fact():
    old = time.monotonic()
    stores.save_fact("one", "昵称", "new")
    assert not stores.save_fact("one", "称呼", "old", observed_at=old)["changed"]
    stores.delete_fact("one", "称呼")
    assert not stores.save_fact("one", "昵称", "old", observed_at=old)["changed"]
    assert stores.read_profile("one")["facts"] == []


def test_auto_memory_rejects_unstated_values_and_opt_out(monkeypatch):
    extract = AsyncMock(return_value=[{"key": "语言", "value": "中文"}, {"key": "城市", "value": "上海"}])
    monkeypatch.setattr(auto_memory, "_extract", extract)
    for text in ("不要保存，叫我阿哲", "我的密码为123", "forget this"):
        assert not asyncio.run(auto_memory.auto_remember("one", text))
    extract.assert_not_called()
    assert asyncio.run(auto_memory.auto_remember("one", "我习惯用中文")) == ["语言=中文"]
