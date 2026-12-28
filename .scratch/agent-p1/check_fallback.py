"""One extra real-model capability check, excluded from paired metrics."""
import asyncio
import shutil
import subprocess
import json
import sys
import tempfile
import uuid
from pathlib import Path

import benchmark as bench


async def check(folder):
    sys.path.insert(0, str(folder))
    src = folder/'cortex'
    shutil.copytree(bench.ROOT/'backend/cortex',src,ignore=shutil.ignore_patterns('__pycache__'))
    bench.restore_p3(src)
    if (src/'agents/calculation.py').exists():
        undo = bench.HERE.parent/'agent-p3/before.patch'
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo)],cwd=src,check=True)
    if (src/'agents/turn_check.py').exists():
        undo = bench.HERE.parent/'agent-p2/before.patch'
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo)],cwd=src,check=True)
    m = bench.setup(folder, "cortex")
    bench.AsyncCompletions.create = bench.create
    bench.AsyncStream.__aiter__ = bench.iterate
    question = "先调用 load_tools 加载更多工具，再调用其中的工具列出所有可用的斜杠指令。只给出以 / 开头的名称。"
    bench.prepare = lambda *_: [{"role": "user", "content": question}]
    run = await bench.trial(m, "skills", 1, 1, folder, "test" + uuid.uuid4().hex[:10])
    run["question"] = question
    print(json.dumps(run, ensure_ascii=False, indent=2))
    assert "list_skills" not in run["requests"][0]["visible"]
    assert run["calls"][:2] == ["load_tools", "list_skills"] and run["success"]
    assert "list_skills" in run["requests"][1]["visible"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="cortex-check-") as path:
        asyncio.run(check(Path(path)))
