import pytest
from cortex import config, experience, task_store


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(config, 'TASK_DB', tmp_path / 'tasks.db')
    task_store.initialize()


def test_recall_verified_method_and_correction_only_where_relevant():
    first = experience.Turn('alice', 'project1', '按 team 分组统计 secret.csv')
    first.observe('analyze_table', {}, True)
    first.observe('analyze_table', {'ok': True, 'matchedRows': 2}, False)
    first.finish({'status': 'checked', 'checks': ['analyze_table']})
    task_store.initialize()
    prompt = experience.Turn('alice', 'project1', '分析 orders.csv').prompt
    assert 'analyze_table' in prompt and '列名' in prompt and 'secret' not in prompt
    assert not experience.Turn('bob', 'project1', '分析 orders.csv').prompt
    assert not experience.Turn('alice', 'project2', '分析 orders.csv').prompt
    assert not experience.Turn('alice', 'project1', '帮我写一封信').prompt
    assert not experience.Turn('alice', 'project1', '不要使用任务经验，分析表格').prompt
    experience.clear('alice', 'project1')
    assert not experience.Turn('alice', 'project1', '分析 orders.csv').prompt


def test_failed_task_learns_only_prevention_not_unverified_success():
    turn = experience.Turn('alice', 'alice', '运行测试')
    turn.observe('read', {'content': 'never store this'}, False)
    turn.observe('exec', {'exitCode': 1}, False)
    turn.finish({'status': 'incomplete', 'pending': ['exec']})
    rows = experience.listing('alice', 'alice')
    assert len(rows) == 1 and rows[0]['kind'] == 'correction' and '退出码' in rows[0]['hint']
    assert 'never store' not in str(rows)
