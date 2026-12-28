"""Replay P8's actual failed write and delivery requests against both isolated registries."""
import asyncio
import importlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
rows = [r for r in map(json.loads, (HERE.parent/'agent-p8/files.jsonl').read_text().splitlines())
        if (r['case'],r['arm'],r['rep']) == ('stock','B',4)]
initial, failed, delivery = rows
assert not failed['success'] and failed['calculationMismatches'] == 3
assert 'write' in delivery['calls']


async def replay(base, label):
    src = base / label
    shutil.copytree(HERE.parents[1]/'backend/cortex', src, ignore=shutil.ignore_patterns('__pycache__'))
    sys.path.insert(0,str(HERE.parent/'agent-ab'))
    from snapshots import restore_p9
    restore_p9(src)
    if label == "P8":
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(HERE/'before.patch')],cwd=src,check=True)
    def mod(part):
        return importlib.import_module(label+'.'+part)
    config = mod('config')
    for attr in ('WORKSPACE_BASE','AUTH_DB','ARTIFACT_DB','PROJECT_DB','TASK_DB'):
        setattr(config,attr,base/('sandbox'+label)/attr)
    identity = mod('identity')
    identity.set_identity("tester", "Replay", True)
    root = config.WORKSPACE_BASE / identity.workspace_id()
    root.mkdir(parents=True)
    for name, text in failed["state"].items():
        assert Path(name).name == name
        (root/name).write_text(text)
    tools = mod('tools').coordinator_tools()
    calc = mod('agents.calculation').GroupSum.parse(failed["prompt"],initial["prompt"])
    table = {t.name:t for t in calc.bind(tools)}
    attempts = 0
    for name, raw in failed["arguments"]:
        assert name in ('read','write')
        if name == 'write':
            attempts += 1
        try:
            await table[name].ainvoke(json.loads(raw))
        except ValueError as e:
            assert name == 'write' and "分组求和不符" in str(e)
        else:
            if name == 'write':
                break
    target = root/'stock.csv'
    before = target.read_text()
    scope = mod("agents.turn_check")
    if label == "P9":
        tools = scope.scoped_tools(tools, scope.read_only_turn(delivery["prompt"]))
    table = {t.name:t for t in tools}
    assert "present_files" in table
    for name, raw in delivery['arguments']:
        if name == 'write' and name in table:
            await table[name].ainvoke(json.loads(raw))
    updated = before == delivery["state"]["stock.csv"]
    after = target.read_text()
    if label == 'P9':
        assert updated and attempts == 1 and calc.corrected == 1
        assert 'write' not in table and before == after
    else:
        assert not updated and attempts == 3 and after != before
    return dict(write_attempts=attempts, correct_before_delivery=updated,
                delivery_write_available='write' in table, changed_during_delivery=after!=before,
                before=before,after=after)


async def main():
    with tempfile.TemporaryDirectory() as d:
        sys.path.insert(0,d)
        result = {k: await replay(Path(d), k) for k in ('P8','P9')}
    print(result)
    Path('stock-replay.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))


if __name__=='__main__':
    asyncio.run(main())
